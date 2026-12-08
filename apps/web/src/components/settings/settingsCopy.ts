import { msg, type Msg } from "gt-react";
import { m } from "../../i18n/messages";
import type { ScheduledTask } from "@t3tools/contracts";

const settingsSourceMessages = {
  "Session sharing": msg("Session sharing"),
  "Session sharing failed": msg("Session sharing failed"),
  "Separate integration session store": msg("Separate integration session store"),
  "Shared sessions appear automatically": msg("Shared sessions appear automatically"),
  "Session sharing unavailable": msg("Session sharing unavailable"),
  "Archive synchronization": msg("Archive synchronization"),
  "Delete synchronization": msg("Delete synchronization"),
  "Shared with the provider": msg("Shared with the provider"),
  "Local archive only": msg("Local archive only"),
  "Local delete only": msg("Local delete only"),
  "Native transcript deletion only": msg("Native transcript deletion only"),
  "Use existing": msg("Use existing"),
  "Already downloaded elsewhere? Paste the model file or folder path": msg(
    "Already downloaded elsewhere? Paste the model file or folder path",
  ),
  "Path to a model file or folder already on this environment": msg(
    "Path to a model file or folder already on this environment",
  ),
  "Could not use a model from that path": msg("Could not use a model from that path"),
  "screen reader announcements": msg("screen reader announcements"),
  "What a screen reader hears from the open thread: a turn starting, needing you, and ending. Status and messages adds what the agent writes before its last message. Everything adds each step.":
    msg(
      "What a screen reader hears from the open thread: a turn starting, needing you, and ending. Status and messages adds what the agent writes before its last message. Everything adds each step.",
    ),
  Everything: msg("Everything"),
  "Status and messages": msg("Status and messages"),
  "Status only": msg("Status only"),
  "Screen reader announcements": msg("Screen reader announcements"),
  "Choose a machine": msg("Choose a machine"),
  "This app cannot confirm it is one of your machines. The pairing code you paste is sent there.":
    msg(
      "This app cannot confirm it is one of your machines. The pairing code you paste is sent there.",
    ),
  "Check this address": msg("Check this address"),
  "Best all-around choice for English dictation": msg(
    "Best all-around choice for English dictation",
  ),
  "Fast and accurate transcription in many European languages": msg(
    "Fast and accurate transcription in many European languages",
  ),
  "Tiny, fast, and runs well on any hardware": msg("Tiny, fast, and runs well on any hardware"),
  "Consistently strong in many languages, best for Greek and Polish": msg(
    "Consistently strong in many languages, best for Greek and Polish",
  ),
  "Broadest language support, but may run a bit slow": msg(
    "Broadest language support, but may run a bit slow",
  ),
  "Multilingual, very accurate in Italian and Spanish. Best on Apple Silicon or discrete GPUs": msg(
    "Multilingual, very accurate in Italian and Spanish. Best on Apple Silicon or discrete GPUs",
  ),
  "Best accuracy across 25 European languages": msg("Best accuracy across 25 European languages"),
  "Fast and accurate, great overall multilingual pick": msg(
    "Fast and accurate, great overall multilingual pick",
  ),
  "Excellent English only model, runs on any hardware": msg(
    "Excellent English only model, runs on any hardware",
  ),
  "Best for Chinese, Cantonese, and Asian languages with English": msg(
    "Best for Chinese, Cantonese, and Asian languages with English",
  ),
  "Best for Japanese, good at Thai, Indonesian, Malay": msg(
    "Best for Japanese, good at Thai, Indonesian, Malay",
  ),
  "Most accurate small model for European languages": msg(
    "Most accurate small model for European languages",
  ),
  "Very accurate English. Slow without a GPU.": msg("Very accurate English. Slow without a GPU."),
  "Best for Arabic and Arabic/English speakers": msg("Best for Arabic and Arabic/English speakers"),
  "Good for Mandarin, English, Japanese": msg("Good for Mandarin, English, Japanese"),
  "Russian only.": msg("Russian only."),
  "Best for Russian dictation. English may be unreliable.": msg(
    "Best for Russian dictation. English may be unreliable.",
  ),
  "Extremely fast English transcription, best on GPU": msg(
    "Extremely fast English transcription, best on GPU",
  ),
  "Accurate with translation support. Best with GPU": msg(
    "Accurate with translation support. Best with GPU",
  ),
  "For clinicians dictating notes. Poor on general speech": msg(
    "For clinicians dictating notes. Poor on general speech",
  ),
  "Tiny English model, virtually instant even on CPU": msg(
    "Tiny English model, virtually instant even on CPU",
  ),
  "For overlapping speakers in meetings, not for solo dictation": msg(
    "For overlapping speakers in meetings, not for solo dictation",
  ),
  "Top accuracy across languages. Best on Apple Silicon or a GPU": msg(
    "Top accuracy across languages. Best on Apple Silicon or a GPU",
  ),
  "Instant Mandarin, Japanese, Korean on any machine. Weak Cantonese": msg(
    "Instant Mandarin, Japanese, Korean on any machine. Weak Cantonese",
  ),
  "Accurate with translation support. Best on Apple Silicon or a GPU.": msg(
    "Accurate with translation support. Best on Apple Silicon or a GPU.",
  ),
  "Wide language support in a relatively small model.": msg(
    "Wide language support in a relatively small model.",
  ),
  "Accurate in many languages. Slow without a GPU": msg(
    "Accurate in many languages. Slow without a GPU",
  ),
  "Taiwan Mandarin with English mixed in. Traditional script, no punctuation": msg(
    "Taiwan Mandarin with English mixed in. Traditional script, no punctuation",
  ),
  "Most languages at usable accuracy. Best on Apple Silicon or a GPU.": msg(
    "Most languages at usable accuracy. Best on Apple Silicon or a GPU.",
  ),

  "Base URL": msg("Base URL"),
  "Search threads": msg("Search threads"),
  sorry: msg("sorry"),

  Auto: msg("Auto"),
  dictionary: msg("dictionary"),
  "Custom (OpenAI-compatible)": msg("Custom (OpenAI-compatible)"),
  "Couldn't read this environment's settings.": msg("Couldn't read this environment's settings."),
  "Your organization's provider policy turns off text generators.": msg(
    "Your organization's provider policy turns off text generators.",
  ),
  "That text generator no longer exists.": msg("That text generator no longer exists."),
  "Restart Liverary. If it stays, run `liverary connect` again.": msg(
    "Restart Liverary. If it stays, run `liverary connect` again.",
  ),

  "Run `liverary connect`, then restart Liverary so it applies the link.": msg(
    "Run `liverary connect`, then restart Liverary so it applies the link.",
  ),
  "The tunnel client (cloudflared) is not running.": msg(
    "The tunnel client (cloudflared) is not running.",
  ),
  "Restart Liverary. If it stays down, check the server log for relay client errors.": msg(
    "Restart Liverary. If it stays down, check the server log for relay client errors.",
  ),
  "A VPN, proxy, or firewall may block it.": msg("A VPN, proxy, or firewall may block it."),
  "The tunnel is up, but it cannot reach the Liverary server on this machine.": msg(
    "The tunnel is up, but it cannot reach the Liverary server on this machine.",
  ),
  "Restart Liverary so the tunnel uses the port the server listens on.": msg(
    "Restart Liverary so the tunnel uses the port the server listens on.",
  ),
  "cloudflared has not connected to Cloudflare yet.": msg(
    "cloudflared has not connected to Cloudflare yet.",
  ),
  "Wait a minute. If it stays, check the network and the server log.": msg(
    "Wait a minute. If it stays, check the network and the server log.",
  ),
  "Cloudflare has no live connection from this machine for the tunnel.": msg(
    "Cloudflare has no live connection from this machine for the tunnel.",
  ),

  "Check the DNS settings on this machine or its VPN.": msg(
    "Check the DNS settings on this machine or its VPN.",
  ),

  "Check the network, VPN, or proxy on this machine.": msg(
    "Check the network, VPN, or proxy on this machine.",
  ),
  "Remove connection": msg("Remove connection"),
  Open: msg("Open"),
  "Must be a coding agent: it reads the pull request over many steps. Off uses the writer model, or Codex or Claude if that model is a text generator.":
    msg(
      "Must be a coding agent: it reads the pull request over many steps. Off uses the writer model, or Codex or Claude if that model is a text generator.",
    ),

  "Transcription hardware and model unloading": msg("Transcription hardware and model unloading"),
  "Welcome page": msg("Welcome page"),

  "Show a predicted next message in the empty composer after a Claude or Codex turn. Tab uses it. Each is an extra cached request on your plan. Needs Codex 0.165+. Claude threads update on restart.":
    msg(
      "Show a predicted next message in the empty composer after a Claude or Codex turn. Tab uses it. Each is an extra cached request on your plan. Needs Codex 0.165+. Claude threads update on restart.",
    ),
  "Suggest next prompt": msg("Suggest next prompt"),
  "On a Mac, clone new worktrees from a checkout cached in the Liverary home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.":
    msg(
      "On a Mac, clone new worktrees from a checkout cached in the Liverary home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
    ),
  "Fast worktree checkout": msg("Fast worktree checkout"),

  "Import from": msg("Import from"),

  "Showing access for": msg("Showing access for"),

  "Clone into host folders": msg("Clone into host folders"),
  Activity: msg({ context: "settingsCopy.ts" })`Activity`,
  "Show all": msg("Show all"),
  "Hide successful": msg("Hide successful"),
  "Hide all": msg("Hide all"),
  Zen: msg("Zen"),
  "Hide the commands, edits, and searches agents run. Hide successful keeps failures. Zen shows only final answers. Approvals, questions, and errors always show.":
    msg(
      "Hide the commands, edits, and searches agents run. Hide successful keeps failures. Zen shows only final answers. Approvals, questions, and errors always show.",
    ),
  "tool calls in chat": msg("tool calls in chat"),
  "Clones go to github.com/owner/repo under the folder above, like ghq.": msg(
    "Clones go to github.com/owner/repo under the folder above, like ghq.",
  ),
  "clone into host folders": msg("clone into host folders"),

  "Auto-detect": msg("Auto-detect"),
  "Transcription language": msg("Transcription language"),

  "Add generator": msg("Add generator"),
  "No text generators yet": msg("No text generators yet"),
  "Add a model API to write thread titles, commit messages, and other short text without starting a coding agent.":
    msg(
      "Add a model API to write thread titles, commit messages, and other short text without starting a coding agent.",
    ),
  "Off · ": msg("Off · "),
  "Show models": msg("Show models"),
  "Use it": msg("Use it"),
  "Thread titles and other generated text": msg("Thread titles and other generated text"),
  "Commit messages, pull requests, and branch names": msg(
    "Commit messages, pull requests, and branch names",
  ),
  "Voice transcript cleanup": msg("Voice transcript cleanup"),
  "Add a text generator": msg("Add a text generator"),
  "Writes thread titles, commit messages, and other short text without starting a coding agent. Your API key is stored on this environment.":
    msg(
      "Writes thread titles, commit messages, and other short text without starting a coding agent. Your API key is stored on this environment.",
    ),
  Service: msg("Service"),
  "API key (optional)": msg("API key (optional)"),
  "Name (optional)": msg("Name (optional)"),
  "e.g. My local model": msg("e.g. My local model"),
  "Save and continue": msg("Save and continue"),
  "Follows the text generation model": msg("Follows the text generation model"),

  "The model list couldn't load.": msg("The model list couldn't load."),
  "Loading the model list.": msg("Loading the model list."),

  "OpenRouter model": msg("OpenRouter model"),
  "No transcription model matches.": msg("No transcription model matches."),
  "Couldn’t save this change. Check your connection and try again.": msg(
    "Couldn’t save this change. Check your connection and try again.",
  ),
  "Replace API key": msg("Replace API key"),
  "Enter API key": msg("Enter API key"),
  "Enter an API key, not a URL or secret reference.": msg(
    "Enter an API key, not a URL or secret reference.",
  ),
  "Updating the key keeps dictation enabled.": msg("Updating the key keeps dictation enabled."),
  "Leave blank to keep the saved key.": msg("Leave blank to keep the saved key."),
  "Manage OpenRouter dictation": msg("Manage OpenRouter dictation"),
  "Retry loading API key": msg("Retry loading API key"),
  "Checking for an API key…": msg("Checking for an API key…"),
  "Retry loading models": msg("Retry loading models"),
  "Loading transcription models…": msg({
    context: "settingsCopy.ts",
  })`Loading transcription models…`,
  "This choice applies only to this device. Choose Off to stop sharing.": msg(
    "This choice applies only to this device. Choose Off to stop sharing.",
  ),
  "Remove key…": msg("Remove key…"),
  "Remove key": msg("Remove key"),
  "Save and enable": msg("Save and enable"),
  "Save key": msg("Save key"),

  "Microphone testing is unavailable in this browser. Use HTTPS or the desktop app.": msg(
    "Microphone testing is unavailable in this browser. Use HTTPS or the desktop app.",
  ),
  "No audio was recorded. Try again.": msg("No audio was recorded. Try again."),
  "Could not record microphone audio. Try again.": msg(
    "Could not record microphone audio. Try again.",
  ),
  "The microphone disconnected.": msg({ context: "settingsCopy.ts" })`The microphone disconnected.`,
  "Could not access the microphone.": msg("Could not access the microphone."),
  "Test microphone": msg("Test microphone"),
  "Cancel microphone test": msg("Cancel microphone test"),
  "Recording time": msg("Recording time"),
  "Microphone input level": msg("Microphone input level"),
  "Opening microphone…": msg("Opening microphone…"),
  "Stop recording": msg("Stop recording"),
  "Pause recording": msg("Pause recording"),
  "Play recording": msg("Play recording"),
  "Recording playback position": msg("Recording playback position"),
  "Record again": msg("Record again"),
  "Could not play this recording. Try recording again.": msg(
    "Could not play this recording. Try recording again.",
  ),

  Immediately: msg("Immediately"),
  "After 2 minutes": msg("After 2 minutes"),
  "After 5 minutes": msg("After 5 minutes"),
  "After 10 minutes": msg("After 10 minutes"),
  "After 15 minutes": msg("After 15 minutes"),
  "After 1 hour": msg("After 1 hour"),
  Recommended: msg("Recommended"),
  "A good default pick for the languages it covers.": msg(
    "A good default pick for the languages it covers.",
  ),
  "Live preview": msg("Live preview"),
  "Shows words in your draft as you speak, before the recording finishes.": msg(
    "Shows words in your draft as you speak, before the recording finishes.",
  ),
  Translate: msg("Translate"),
  "Can write English text from speech in another language. Turn on Translate to English to use it.":
    msg(
      "Can write English text from speech in another language. Turn on Translate to English to use it.",
    ),
  "Verifying download…": msg("Verifying download…"),

  Selected: msg("Selected"),
  "Use model": msg("Use model"),

  Misspelling: msg("Misspelling"),
  Alias: msg("Alias"),
  "Project dictionary": msg("Project dictionary"),
  "Shared dictionary": msg("Shared dictionary"),
  "project dictionary": msg("project dictionary"),
  "shared dictionary": msg("shared dictionary"),
  "Cleanup model not saved": msg("Cleanup model not saved"),
  "Cleanup model": msg("Cleanup model"),
  "Model for transcript cleanup, such as a cheaper or faster one. When disabled, use the text generation model configured for this environment.":
    msg(
      "Model for transcript cleanup, such as a cheaper or faster one. When disabled, use the text generation model configured for this environment.",
    ),
  "Connect an environment first.": msg("Connect an environment first."),
  "Use a separate cleanup model": msg("Use a separate cleanup model"),
  "Could not load transcription models": msg("Could not load transcription models"),
  Hardware: msg("Hardware"),
  "Auto uses the environment’s GPU when it has one.": msg(
    "Auto uses the environment’s GPU when it has one.",
  ),
  "Could not change transcription hardware": msg("Could not change transcription hardware"),
  "Transcription hardware": msg("Transcription hardware"),
  "Selected GPU": msg("Selected GPU"),
  "Unload model": msg("Unload model"),
  "Release the model’s memory on the environment after it sits idle.": msg(
    "Release the model’s memory on the environment after it sits idle.",
  ),
  "Could not change when the model unloads": msg("Could not change when the model unloads"),
  "Search languages": msg("Search languages"),
  "Browse models by language": msg("Browse models by language"),
  "All languages": msg("All languages"),
  "No languages match.": msg("No languages match."),
  "Search transcription models": msg("Search transcription models"),
  "Search models": msg("Search models"),
  "Sort by": msg("Sort by"),
  "Downloaded only": msg("Downloaded only"),
  "Transcription models": msg("Transcription models"),
  "Could not download the model": msg("Could not download the model"),
  "Could not select the model": msg("Could not select the model"),
  "Could not cancel the download": msg("Could not cancel the download"),
  "Could not delete the model": msg("Could not delete the model"),
  "Test model": msg("Test model"),
  "Waiting for the environment to connect": msg("Waiting for the environment to connect"),
  "Close model test": msg("Close model test"),
  "Test transcript": msg("Test transcript"),
  "No speech recognized. Try again.": msg("No speech recognized. Try again."),
  "Manage OpenRouter": msg("Manage OpenRouter"),
  "Manage key": msg("Manage key"),

  Microphone: msg("Microphone"),
  "Refresh microphones": msg({ context: "settingsCopy.ts" })`Refresh microphones`,
  "Dictation shortcut": msg("Dictation shortcut"),
  "Dictation shortcut mode": msg("Dictation shortcut mode"),
  Transcription: msg("Transcription"),
  "Transcribe with": msg("Transcribe with"),
  Use: msg("Use"),
  "Chosen environment (unavailable)": msg("Chosen environment (unavailable)"),
  "unavailable environment": msg("unavailable environment"),
  "On an environment": msg("On an environment"),
  Language: msg("Language"),
  "Translate to English": msg("Translate to English"),
  "Speak any language and get English text.": msg("Speak any language and get English text."),
  "Silence filtering": msg("Silence filtering"),
  "Remove filler words": msg("Remove filler words"),
  "Remove filler words like “um” and “uh” from transcripts.": msg(
    "Drop “um” and “uh” from transcripts.",
  ),
  Dictionary: msg("Dictionary"),

  "Clean up transcripts": msg("Clean up transcripts"),
  "Fixes punctuation, numbers, and spoken corrections with the cleanup model on the draft’s environment. Sends the transcript and nearby draft text, never audio.":
    msg(
      "Fixes punctuation, numbers, and spoken corrections with the cleanup model on the draft’s environment. Sends the transcript and nearby draft text, never audio.",
    ),
  "Cleanup instructions": msg("Cleanup instructions"),
  "Built-in": msg("Built-in"),
  "Custom cleanup instructions": msg("Custom cleanup instructions"),
  "Correction cue": msg("Correction cue"),

  "New thread each run": msg("New thread each run"),
  "One thread, continuing the conversation": msg("One thread, continuing the conversation"),
  "One thread, fresh session each run": msg("One thread, fresh session each run"),
  "Started by the first run": msg("Started by the first run"),
  "Destination thread": msg("Destination thread"),
  "Search all threads...": msg("Search all threads..."),
  "No threads found.": msg("No threads found."),
  "Deleting the thread also deletes this task.": msg("Deleting the thread also deletes this task."),
  "The first run starts a thread with the workspace and model below. Later runs continue that conversation.":
    msg(
      "The first run starts a thread with the workspace and model below. Later runs continue that conversation.",
    ),
  "The first run starts a thread with the workspace and model below. Later runs post there, each in a fresh session without earlier runs' context.":
    msg(
      "The first run starts a thread with the workspace and model below. Later runs post there, each in a fresh session without earlier runs' context.",
    ),
  "Each run starts a fresh session in this thread, without earlier runs' context.": msg(
    "Each run starts a fresh session in this thread, without earlier runs' context.",
  ),

  Reclaim: msg("Reclaim"),
  "Restart and reclaim": msg("Restart and reclaim"),

  "Tool calls in chat": msg("Tool calls in chat"),
  "For thread titles and other generated text. Source control has its own setting. Text generators from Providers also appear here.":
    msg(
      "For thread titles and other generated text. Source control has its own setting. Text generators from Providers also appear here.",
    ),
  "See your agents and import projects.": msg("See your agents and import projects."),
  Voice: msg("Voice"),
  "Text generators": msg("Text generators"),

  "Could not install liverary": msg("Could not install liverary"),
  "Could not remove liverary": msg("Could not remove liverary"),
  "Could not add liverary to PATH": msg("Could not add liverary to PATH"),
  "Add to PATH": msg("Add to PATH"),
  "Show folder threads on two lines: the title, then the branch, pull request, and agent.": msg(
    "Show folder threads on two lines: the title, then the branch, pull request, and agent.",
  ),

  retrying: msg("retrying"),
  "Choose files": msg("Choose files"),
  "All checkouts": msg("All checkouts"),
  "Saved. Restart the server to apply.": msg("Saved. Restart the server to apply."),
  "Prompt preview example": msg("Prompt preview example"),
  "trace ID": msg("trace ID"),
  "webhook URL": msg("webhook URL"),
  "project actions update": msg("project actions update"),
  "action shortcut update": msg("action shortcut update"),
  "action shortcut removal": msg("action shortcut removal"),

  "Last Seen": msg("Last Seen"),
  Renderer: msg("Renderer"),
  Monitor: msg("Monitor"),
  Connecting: msg("Connecting"),
  Reconnecting: msg("Reconnecting"),
  "Install Git from https://git-scm.com/downloads or with your package manager.": msg`Install Git from ${{ url: "https://git-scm.com/downloads" }} or with your package manager.`,
  "Install Jujutsu with `brew install jj` or from https://github.com/jj-vcs/jj.": msg`Install Jujutsu with ${{ command: "`brew install jj`" }} or from ${{ url: "https://github.com/jj-vcs/jj" }}.`,
  "Install the GitHub command-line tool (`gh`) via https://cli.github.com/ or your package manager (for example `brew install gh`).": msg`Install the GitHub command-line tool (${{ cli: "`gh`" }}) via ${{ url: "https://cli.github.com/" }} or your package manager (for example ${{ command: "`brew install gh`" }}).`,
  "Install the GitLab command-line tool (`glab`) from https://gitlab.com/gitlab-org/cli or your package manager (for example `brew install glab`).": msg`Install the GitLab command-line tool (${{ cli: "`glab`" }}) from ${{ url: "https://gitlab.com/gitlab-org/cli" }} or your package manager (for example ${{ command: "`brew install glab`" }}).`,
  "Every GitHub host gh is signed in to is turned off in Settings → Source Control.": msg(
    "Every GitHub host gh is signed in to is turned off in Settings → Source Control.",
  ),
  "Run `gh auth login` to authenticate GitHub CLI with an active account.": msg(
    "Run `gh auth login` to authenticate GitHub CLI with an active account.",
  ),
  "GitHub CLI is too old to report sign-in status. Update `gh` to 2.81.0 or newer (for example `brew upgrade gh`) and rescan.":
    msg(
      "GitHub CLI is too old to report sign-in status. Update `gh` to 2.81.0 or newer (for example `brew upgrade gh`) and rescan.",
    ),
  "Run `gh auth login` to authenticate GitHub CLI.": msg(
    "Run `gh auth login` to authenticate GitHub CLI.",
  ),
  "GitHub CLI auth status could not be parsed.": msg("GitHub CLI auth status could not be parsed."),
  "Run `glab auth login` to authenticate GitLab CLI.": msg(
    "Run `glab auth login` to authenticate GitLab CLI.",
  ),
  "GitLab CLI auth status could not be parsed.": msg("GitLab CLI auth status could not be parsed."),
  "The hosting service did not answer in time. Refresh to try again.": msg(
    "The hosting service did not answer in time. Refresh to try again.",
  ),
  "read and write access to pull requests and contents": msg(
    "read and write access to pull requests and contents",
  ),
  hours: msg("Time"),
  "Show full message": msg("Show full message"),
  "minutes, optional": msg("minutes, optional"),
  "template, optional": msg("template, optional"),
  "seconds, 10–3600": msg("seconds, 10–3600"),
  "Click to reveal account": msg({ context: "settingsCopy.ts" })`Click to reveal account`,
  "Click to hide account": msg({ context: "settingsCopy.ts" })`Click to hide account`,
  "Show account": msg("Show account"),
  "Hide account": msg("Hide account"),
  Unknown: msg("Unknown"),

  "Select icon": msg("Select icon"),
  "Toggle account visibility": msg("Toggle account visibility"),
  "Prompt font preview": msg("Prompt font preview"),
  "Signed-in GitHub account": msg("Signed-in GitHub account"),
  "Toggle source control account visibility": msg("Toggle source control account visibility"),
  "Connection failed": msg("Connection failed"),
  "Switched off": msg("Switched off"),
  "Opened window": msg("Opened window"),
  "Run failed": msg("Run failed"),
  "Bad signature": msg("Bad signature"),
  "Task paused": msg("Task paused"),
  "Rate limited": msg("Rate limited"),
  "Too old": msg("Too old"),
  Battery: msg("Battery"),
  Suspended: msg("Suspended"),
  Locked: msg("Locked"),
  Unlocked: msg("Unlocked"),
  Restarting: msg("Restarting"),
  "Request accepted": msg("Request accepted"),
  Duplicate: msg("Duplicate"),
  Coalesced: msg("Coalesced"),
  Filtered: msg("Filtered"),
  Sun: msg("Sun"),
  Mon: msg("Mon"),
  Tue: msg("Tue"),
  Wed: msg("Wed"),
  Thu: msg("Thu"),
  Fri: msg("Fri"),
  Sat: msg("Sat"),
  Su: msg("Su"),
  Mo: msg("Mo"),
  Tu: msg("Tu"),
  We: msg("We"),
  Th: msg("Th"),
  Fr: msg("Fr"),
  Sa: msg("Sa"),
  Daily: msg("Daily"),
  Weekdays: msg("Weekdays"),
  In: msg("In"),
  Today: msg("Today"),
  Tomorrow: msg("Tomorrow"),
  Monday: msg("Monday"),
  Tuesday: msg("Tuesday"),
  Wednesday: msg("Wednesday"),
  Thursday: msg("Thursday"),
  Friday: msg("Friday"),
  Saturday: msg("Saturday"),
  Sunday: msg("Sunday"),
  Show: msg({ context: "settingsCopy.ts" })`Show`,
  Installing: msg("Installing"),
  "in under a minute": msg("in under a minute"),
  "Rotate this webhook URL? The current URL stops working.": msg(
    "Rotate this webhook URL? The current URL stops working.",
  ),
  "Scheduled task is incomplete": msg("Scheduled task is incomplete"),
  "Add a title, prompt, project, and model.": msg("Add a title, prompt, project, and model."),
  "Invalid filter": msg("Invalid filter"),
  "Signing secret is required": msg("Signing secret is required"),
  "Enter the signature header and secret.": msg("Enter the signature header and secret."),
  "Invalid interval": msg("Invalid interval"),
  "Enter an interval of at least one minute.": msg("Enter an interval of at least one minute."),
  "Checkout path is required": msg("Checkout path is required"),
  "Enter the path of the checkout to run in.": msg("Enter the path of the checkout to run in."),
  "Could not save scheduled task": msg("Could not save scheduled task"),
  "This setting is environment-wide and cannot be overridden by a project.": msg(
    "This setting is environment-wide and cannot be overridden by a project.",
  ),
  "Connect the selected checkouts, or update their environments, to save a project override.": msg(
    "Connect the selected checkouts, or update their environments, to save a project override.",
  ),
  "an environment": msg("an environment"),
  "Connect the selected checkouts, or update their environments, to reset this override.": msg(
    "Connect the selected checkouts, or update their environments, to reset this override.",
  ),
  "Connect the environments to reset these overrides.": msg(
    "Connect the environments to reset these overrides.",
  ),
  "Enter the 1Password account.": msg("Enter the 1Password account."),
  "The name needs at least one letter or digit.": msg(
    "The name needs at least one letter or digit.",
  ),
  "A secret provider with this name exists.": msg("A secret provider with this name exists."),
  "Select a project to choose one of its checkouts.": msg(
    "Select a project to choose one of its checkouts.",
  ),
  "Headers must be valid JSON.": msg("Headers must be valid JSON."),
  "Headers must be a JSON object with string values.": msg(
    "Headers must be a JSON object with string values.",
  ),
  "Failed to add backend.": msg("Failed to add backend."),
  "Could not add the route.": msg("Could not add the route."),
  "Not connected yet.": msg("Not connected yet."),
  "Failed to create pairing URL.": msg("Failed to create pairing URL."),
  "Pauses probes for idle clients, locked hosts, or low power mode.": msg(
    "Pauses probes for idle clients, locked hosts, or low power mode.",
  ),
  "Allows scoped background probes while any subscribed client remains connected.": msg(
    "Allows scoped background probes while any subscribed client remains connected.",
  ),
  "Also pauses background probes when the host or client is on battery.": msg(
    "Also pauses background probes when the host or client is on battery.",
  ),
  "That profile is no longer available. Choose where to import these cookies.": msg(
    "That profile is no longer available. Choose where to import these cookies.",
  ),
  "no cookies": msg("no cookies"),
  "Could not open System Settings. Try Allow again.": msg(
    "Could not open System Settings. Try Allow again.",
  ),
  "You've reached the profile limit. Choose an existing profile to import into.": msg(
    "You've reached the profile limit. Choose an existing profile to import into.",
  ),
  "Created for these cookies": msg("Created for these cookies"),
  "Existing profile": msg("Existing profile"),
  "Turn on Network access to detect Tailscale.": msg("Turn on Network access to detect Tailscale."),
  "Start Tailscale to set up HTTPS access through MagicDNS.": msg(
    "Start Tailscale to set up HTTPS access through MagicDNS.",
  ),
  "Up to date": msg("Up to date"),
  "Downloading update": msg("Downloading update"),
  "Update downloaded": msg("Update downloaded"),
  "SSH host or alias is required.": msg("SSH host or alias is required."),
  "SSH port must be between 1 and 65535.": msg("SSH port must be between 1 and 65535."),
  "Enter a backend host.": msg("Enter a backend host."),
  "Enter a pairing code.": msg("Enter a pairing code."),
  "Failed to connect SSH host.": msg("Failed to connect SSH host."),
  "Opens the hosted app, no install needed": msg("Opens the hosted app, no install needed"),
  "Devices on the same network": msg("Devices on the same network"),
  "Devices on your private network": msg("Devices on your private network"),
  "Reachable from anywhere": msg("Reachable from anywhere"),
  "Clients on this machine": msg("Clients on this machine"),
  "Connection checks passed": msg("Connection checks passed"),
  "Check access before saving": msg("Check access before saving"),
  "Multiple hosts match this SSH destination. Select the environment to edit its hosts.": msg(
    "Multiple hosts match this SSH destination. Select the environment to edit its hosts.",
  ),
  "Device host not removed everywhere": msg("Device host not removed everywhere"),
  "Device host not saved everywhere": msg("Device host not saved everywhere"),
  "Simlock host not saved everywhere": msg("Simlock host not saved everywhere"),
  "Simlock host not removed everywhere": msg("Simlock host not removed everywhere"),
  "Not added": msg("Not added"),
  "Unable to open logs folder.": msg("Unable to open logs folder."),
  "Sessions at once": msg("Sessions at once"),
  "Session minutes": msg("Session minutes"),
  "Idle minutes": msg("Idle minutes"),
  "Connect to this environment to change its icon.": msg(
    "Connect to this environment to change its icon.",
  ),
  "Your session on this environment cannot change its settings.": msg(
    "Your session on this environment cannot change its settings.",
  ),
  "Reorder routes": msg("Reorder routes"),
  "Show full error": msg("Show full error"),
  "Browser profile data is not available to clear.": msg(
    "Browser profile data is not available to clear.",
  ),
  "Browser profile limit reached.": msg("Browser profile limit reached."),
  "Your default browser": msg("Your default browser"),
  "This connection cannot change device settings.": msg(
    "This connection cannot change device settings.",
  ),
  "Connect to an environment before removing this profile.": msg(
    "Connect to an environment before removing this profile.",
  ),
  "Profile data could not be deleted. Try again.": msg(
    "Profile data could not be deleted. Try again.",
  ),
  "Only available in the desktop app.": msg("Only available in the desktop app."),
  "Searching project files…": msg("Searching project files…"),
  "Indexing project files…": msg("Indexing project files…"),
  "No matching image files.": msg("No matching image files."),
  "No image files found.": msg("No image files found."),
  "Could not open the provider link.": msg("Could not open the provider link."),
  "Could not load the sign-in terminal. Cancel and retry sign-in.": msg(
    "Could not load the sign-in terminal. Cancel and retry sign-in.",
  ),
  "read and act": msg("read and act"),
  "read PRs": msg("read PRs"),
  "Backend child": msg("Backend child"),
  "Electron main": msg("Electron main"),
  "Electron utility": msg("Electron utility"),
  "Liverary process": msg("Liverary process"),
  "Storage bytes": msg("Storage bytes"),
  "Logical bytes": msg("Logical bytes"),
  "No reported errors": msg("No reported errors"),
  "This environment is no longer available.": msg("This environment is no longer available."),
  "This project has no checkout on this environment.": msg(
    "This project has no checkout on this environment.",
  ),
  "This checkout's environment is no longer available.": msg(
    "This checkout's environment is no longer available.",
  ),
  "Devices at once": msg("Devices at once"),
  "Lease minutes": msg("Lease minutes"),
  "Give the host a label.": msg("Give the host a label."),
  "Enter the gateway's origin, such as https://gateway.example.ts.net:4700.": msg(
    "Enter the gateway's origin, such as https://gateway.example.ts.net:4700.",
  ),
  "Keep the limits within the ranges shown.": msg("Keep the limits within the ranges shown."),
  "Checking snapshots…": msg("Checking snapshots…"),
  "Not supported on this platform.": msg("Not supported on this platform."),
  "Turn this on to set up snapshots.": msg("Turn this on to set up snapshots."),
  "Capture needs attention": msg("Capture needs attention"),
  "Check capture access in setup": msg("Check capture access in setup"),
  "Install the capture helper to continue": msg("Install the capture helper to continue"),
  "Set up active-window snapshots": msg("Set up active-window snapshots"),
  "Manual capture only. You'll choose a window each time": msg(
    "Manual capture only. You'll choose a window each time",
  ),
  "Enable capture to continue": msg("Enable capture to continue"),
  "Connecting your shortcut…": msg("Connecting your shortcut…"),
  "Waiting for shortcut permission": msg("Waiting for shortcut permission"),
  "Ready to capture": msg("Ready to capture"),
  "Use your shortcut from another app": msg("Use your shortcut from another app"),
  "Finish shortcut setup": msg("Finish shortcut setup"),
  "Approve the shortcut permission prompt to continue.": msg(
    "Approve the shortcut permission prompt to continue.",
  ),
  "Shortcut saved.": msg("Shortcut saved."),
  "Continue setup": msg("Continue setup"),
  "Manage capture": msg("Manage capture"),
  "Capture effects aren't available on this desktop.": msg(
    "Capture effects aren't available on this desktop.",
  ),
  "Install or update the capture helper to enable effects.": msg(
    "Install or update the capture helper to enable effects.",
  ),
  "Capture effects aren't available on Niri.": msg("Capture effects aren't available on Niri."),
  "Update the GNOME extension, then sign out and back in to enable effects.": msg(
    "Update the GNOME extension, then sign out and back in to enable effects.",
  ),
  "Finish extension setup to enable effects.": msg("Finish extension setup to enable effects."),
  "Automatic capture isn't available here. Choose a window instead.": msg(
    "Automatic capture isn't available here. Choose a window instead.",
  ),
  "Capture a window and attach it to your current draft.": msg(
    "Capture a window and attach it to your current draft.",
  ),
  "This desktop only provides a screenshot.": msg("This desktop only provides a screenshot."),
  "Update the desktop app to use snapshots.": msg("Update the desktop app to use snapshots."),
  "Couldn't check capture setup": msg("Couldn't check capture setup"),
  "Couldn't open shortcut permissions": msg("Couldn't open shortcut permissions"),
  "Couldn't complete capture setup": msg("Couldn't complete capture setup"),
  "Couldn't save capture settings": msg("Couldn't save capture settings"),
  "Couldn't allow app text capture": msg("Couldn't allow app text capture"),
  "Checking shortcut…": msg("Checking shortcut…"),
  "Ready to save.": msg("Ready to save."),
  "Try a shortcut such as Ctrl+Shift+2.": msg("Try a shortcut such as Ctrl+Shift+2."),
  "Couldn't verify capture access": msg("Couldn't verify capture access"),
  "Couldn't close capture setup": msg("Couldn't close capture setup"),
  "Still unable to check access. See Advanced for help.": msg(
    "Still unable to check access. See Advanced for help.",
  ),
  "Ready. You'll choose a window each time.": msg("Ready. You'll choose a window each time."),
  "Still waiting for you to sign out and back in.": msg(
    "Still waiting for you to sign out and back in.",
  ),
  "Ready. Continue to choose your shortcut.": msg("Ready. Continue to choose your shortcut."),
  "Not ready yet. Finish the step above.": msg("Not ready yet. Finish the step above."),
  "Permission status unavailable": msg("Permission status unavailable"),
  "Choose your shortcut": msg("Choose your shortcut"),
  "Click the shortcut, then press the keys you want.": msg(
    "Click the shortcut, then press the keys you want.",
  ),
  "Choose your keys, then approve the permission prompt if asked.": msg(
    "Choose your keys, then approve the permission prompt if asked.",
  ),
  "Use both Shift keys, or record a different shortcut.": msg(
    "Use both Shift keys, or record a different shortcut.",
  ),
  "Passed for today": msg("Passed for today"),
  "Duplicate of an option above": msg("Duplicate of an option above"),
  "Same time as an option above": msg("Same time as an option above"),
  "Signed in": msg("Signed in"),
  "Approve the app on GitHub to finish signing in.": msg(
    "Approve the app on GitHub to finish signing in.",
  ),
  "A far higher GitHub API rate limit than a personal token or gh login.": msg(
    "A far higher GitHub API rate limit than a personal token or gh login.",
  ),
  "Set by environment": msg("Set by environment"),
  "Set by desktop": msg("Set by desktop"),
  "Toolbar text": msg("Toolbar text"),
  "Toolbar control text": msg("Toolbar control text"),
  "Error text": msg("Error text"),
  "Warning text": msg("Warning text"),
  "Update text": msg("Update text"),
  "Name your theme first.": msg("Name your theme first."),
  "Theme saved, but it could not be made active. Try again.": msg(
    "Theme saved, but it could not be made active. Try again.",
  ),
  "Could not save the theme.": msg("Could not save the theme."),
  "Could not create the theme.": msg("Could not create the theme."),
  "Could not read that file. Paste the JSON below instead.": msg(
    "Could not read that file. Paste the JSON below instead.",
  ),
  "not a theme file": msg("not a theme file"),
  "could not install": msg("could not install"),
  "Theme added, but it could not be selected. Try again.": msg(
    "Theme added, but it could not be selected. Try again.",
  ),
  "That theme file is invalid.": msg("That theme file is invalid."),
  "Open VSX search failed.": msg("Open VSX search failed."),
  "Installed themes could not be read.": msg("Installed themes could not be read."),
  "That theme could not be added.": msg("That theme could not be added."),
  "This connection cannot test device hosts.": msg("This connection cannot test device hosts."),
  "No available machine, or another action change is saving.": msg(
    "No available machine, or another action change is saving.",
  ),
  "Could not start shortcut recording.": msg("Could not start shortcut recording."),
  "Add a letter, number, or function key to your shortcut.": msg(
    "Add a letter, number, or function key to your shortcut.",
  ),
  "Settings content": msg("Settings content"),
  "Try a broader search.": msg("Try a broader search."),
  Added: msg("Added"),
  "Logging out": msg("Logging out"),
  "Log out": msg("Log out"),
  Loading: msg("Loading"),
  Imported: msg("Imported"),
  Importing: msg("Importing"),
  Import: msg("Import"),
  Deleting: msg("Deleting"),
  Delete: msg("Delete"),
  "Load more": msg("Load more"),
  "List providers": msg("List providers"),
  Configured: msg("Configured"),
  Disable: msg("Disable"),
  "Finish later": msg("Finish later"),
  "Route added": msg("Route added"),
  "Environment connected": msg("Environment connected"),
  "Could not add backend": msg("Could not add backend"),
  "Backend added": msg("Backend added"),
  "The environment is saved and will reconnect on app startup.": msg(
    "The environment is saved and will reconnect on app startup.",
  ),
  Host: msg("Host"),
  "Paste a full pairing URL here to fill both fields automatically.": msg(
    "Paste a full pairing URL here to fill both fields automatically.",
  ),
  "Adding…": msg("Adding…"),
  "Add route": msg("Add route"),
  "Add environment": msg("Add environment"),
  "SSH host or alias": msg("SSH host or alias"),
  "Search hosts or type devbox": msg("Search hosts or type devbox"),
  "Loading hosts…": msg("Loading hosts…"),
  Username: msg("Username"),
  Port: msg("Port"),
  "Add Environment": msg("Add Environment"),
  "Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.":
    msg(
      "Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.",
    ),
  "Pair another environment to this client.": msg("Pair another environment to this client."),
  "Remote link": msg("Remote link"),
  "Enter a backend host and pairing code.": msg("Enter a backend host and pairing code."),
  "Use local SSH config, agent, and tunnels for the backend.": msg(
    "Use local SSH config, agent, and tunnels for the backend.",
  ),
  "Adding...": msg("Adding..."),
  "Add a CLIProxyAPI hub": msg("Add a CLIProxyAPI hub"),
  "Hub URL": msg("Hub URL"),
  "Label (optional)": msg("Label (optional)"),
  "Defaults to the hub's host name": msg("Defaults to the hub's host name"),
  "Add hub": msg("Add hub"),
  Unarchive: msg("Unarchive"),
  "Failed to unarchive thread": msg("Failed to unarchive thread"),
  "Failed to delete thread": msg("Failed to delete thread"),
  "Loading archived threads": msg("Loading archived threads"),
  "Could not load archived threads": msg("Could not load archived threads"),
  "No archived threads": msg("No archived threads"),
  "Checking connected environments.": msg("Checking connected environments."),
  "Archived threads will appear here.": msg("Archived threads will appear here."),
  "Archived thread action failed": msg("Archived thread action failed"),
  "Granted scopes": msg("Granted scopes"),
  "Could not copy hosted app link": msg("Could not copy hosted app link"),
  "Could not copy pairing URL": msg("Could not copy pairing URL"),
  "Could not copy pairing code": msg("Could not copy pairing code"),
  "Clipboard copy unavailable": msg("Clipboard copy unavailable"),
  "Showing the full value instead.": msg("Showing the full value instead."),
  "Pairing link scopes": msg("Pairing link scopes"),
  "Create a new link to share from this client.": msg(
    "Create a new link to share from this client.",
  ),
  "Copy the token and pair from another client using this backend's reachable host.": msg(
    "Copy the token and pair from another client using this backend's reachable host.",
  ),
  Share: msg("Share"),
  "Copy code": msg("Copy code"),
  "Show link": msg("Show link"),
  "Show code": msg("Show code"),
  "Hosted app pairing link": msg("Hosted app pairing link"),
  "Pairing link": msg({ context: "settingsCopy.ts" })`Pairing link`,
  "Clipboard copy is unavailable here. Open or manually copy this hosted app link on the device you want to connect.":
    msg(
      "Clipboard copy is unavailable here. Open or manually copy this hosted app link on the device you want to connect.",
    ),
  "Clipboard copy is unavailable here. Open or manually copy this full pairing URL on the device you want to connect.":
    msg(
      "Clipboard copy is unavailable here. Open or manually copy this full pairing URL on the device you want to connect.",
    ),
  "Clipboard copy is unavailable here. Manually copy this code into another client.": msg(
    "Clipboard copy is unavailable here. Manually copy this code into another client.",
  ),
  "Pairing link. Scan to open on another device": msg(
    "Pairing link. Scan to open on another device",
  ),
  "Revoking…": msg("Revoking…"),
  Revoke: msg("Revoke"),
  "Endpoint the pairing QR code and URL use": msg("Endpoint the pairing QR code and URL use"),
  "Reach this machine via": msg("Reach this machine via"),
  "Copy link": msg("Copy link"),
  "Copy code only": msg("Copy code only"),
  "No QR for this endpoint. Another device scanning a loopback link would dial itself; copy the URL for use on this machine instead.":
    msg(
      "No QR for this endpoint. Another device scanning a loopback link would dial itself; copy the URL for use on this machine instead.",
    ),
  "This device": msg("This device"),
  "Client scopes": msg("Client scopes"),
  "Could not create pairing URL": msg("Could not create pairing URL"),
  "Revoke others": msg("Revoke others"),
  "Create pairing link": msg("Create pairing link"),
  "Generate a one-time link that another device can use to pair with this backend as an authorized client.":
    msg(
      "Generate a one-time link that another device can use to pair with this backend as an authorized client.",
    ),
  "Client label (optional)": msg("Client label (optional)"),
  "e.g. Living room iPad": msg("e.g. Living room iPad"),
  "Limit what the paired client can do.": msg("Limit what the paired client can do."),
  "Read only": msg("Read only"),
  Standard: msg("Standard"),
  "Select at least one permission.": msg("Select at least one permission."),
  "This client can create or revoke access for other devices.": msg(
    "This client can create or revoke access for other devices.",
  ),
  "Creating…": msg("Creating…"),
  "No pairing links or client sessions.": msg("No pairing links or client sessions."),
  "Setup required": msg("Setup required"),
  "Set as default": msg("Set as default"),
  Hide: msg("Hide"),
  "Reachable at": msg("Reachable at"),
  "Pause when host is locked": msg("Pause when host is locked"),
  "Pause on host low power": msg("Pause on host low power"),
  "Pause on client low power": msg("Pause on client low power"),
  "Pause on battery": msg("Pause on battery"),
  "Background Activity": msg("Background Activity"),
  "Tune the shared power policy and the background intervals that feed it.": msg(
    "Tune the shared power policy and the background intervals that feed it.",
  ),
  "Shared policy": msg("Shared policy"),
  "Controls whether background work may run after a subscribed interval fires.": msg(
    "Controls whether background work may run after a subscribed interval fires.",
  ),
  "Shared background policy": msg("Shared background policy"),
  "Refresh remote branch status in the background.": msg(
    "Refresh remote branch status in the background.",
  ),
  "Provider health interval": msg("Provider health interval"),
  "Refresh provider availability, versions, and auth state. Model catalog updates follow Provider update checks.":
    msg(
      "Refresh provider availability, versions, and auth state. Model catalog updates follow Provider update checks.",
    ),
  "Host power monitor": msg("Host power monitor"),
  "Poll host power state while clients are active.": msg(
    "Poll host power state while clients are active.",
  ),
  "Idle host monitor": msg("Idle host monitor"),
  "Poll host power state when no foreground client is active.": msg(
    "Poll host power state when no foreground client is active.",
  ),
  "This shared policy gates background work such as Git refreshes and provider health probes after their individual intervals elapse.":
    msg(
      "This shared policy gates background work such as Git refreshes and provider health probes after their individual intervals elapse.",
    ),
  "background activity": msg("background activity"),
  "Background activity profile": msg("Background activity profile"),
  "Configure advanced background activity": msg("Configure advanced background activity"),
  "Configure background activity": msg("Configure background activity"),
  Quit: msg("Quit"),
  "I’ve quit it": msg("I’ve quit it"),
  "Full Disk Access": msg("Full Disk Access"),
  "Access is still required. Quit and reopen Liverary if you just allowed it, then retry the import.":
    msg(
      "Access is still required. Quit and reopen Liverary if you just allowed it, then retry the import.",
    ),
  "If access doesn't update after you allow it, quit and reopen Liverary, then retry the import.":
    msg(
      "If access doesn't update after you allow it, quit and reopen Liverary, then retry the import.",
    ),
  From: msg({ context: "settingsCopy.ts" })`From`,
  Into: msg("Into"),
  "New profile": msg("New profile"),
  "Importing cookies": msg("Importing cookies"),
  "This may take a moment.": msg("This may take a moment."),
  "Importing…": msg({ context: "settingsCopy.ts" })`Importing…`,
  Checking: msg("Checking"),
  "Checking Full Disk Access.": msg("Checking Full Disk Access."),
  "Checking whether the browser has closed.": msg("Checking whether the browser has closed."),
  "Checking access…": msg("Checking access…"),
  "No cookies found": msg("No cookies found"),
  Skipped: msg("Skipped"),
  Close: msg("Close"),
  "Try again": msg("Try again"),
  "Couldn't prepare the changes. Check Advanced for help.": msg(
    "Couldn't prepare the changes. Check Advanced for help.",
  ),
  "Shortcut saved": msg("Shortcut saved"),
  "Couldn't save your shortcut. Review the changes and try again.": msg(
    "Couldn't save your shortcut. Review the changes and try again.",
  ),
  Shortcut: msg("Shortcut"),
  "Press your shortcut. Esc cancels.": msg("Press your shortcut. Esc cancels."),
  "Saved, but the shortcut needs attention. Check Advanced for help.": msg(
    "Saved, but the shortcut needs attention. Check Advanced for help.",
  ),
  "Shortcut removed.": msg("Shortcut removed."),
  "Review the change below to remove your shortcut.": msg(
    "Review the change below to remove your shortcut.",
  ),
  "Review the change below, then save your shortcut.": msg(
    "Review the change below, then save your shortcut.",
  ),
  "There's no capture shortcut to remove.": msg("There's no capture shortcut to remove."),
  "This shortcut is already set up.": msg("This shortcut is already set up."),
  "Shortcut changes": msg("Shortcut changes"),
  "Only these changes will be saved. We'll keep a backup.": msg(
    "Only these changes will be saved. We'll keep a backup.",
  ),
  "Saving…": msg("Saving…"),
  "Save shortcut": msg("Save shortcut"),
  "Remove shortcut": msg("Remove shortcut"),
  "Allow Liverary to read your desktop settings. You'll review any changes here before saving.":
    msg(
      "Allow Liverary to read your desktop settings. You'll review any changes here before saving.",
    ),
  "Preparing changes…": msg("Preparing changes…"),
  "Review changes": msg("Review changes"),
  "Connecting to your desktop…": msg("Connecting to your desktop…"),
  "Restart Liverary to finish connecting your shortcut.": msg(
    "Restart Liverary to finish connecting your shortcut.",
  ),
  Troubleshooting: msg("Troubleshooting"),
  "Settings file": msg("Settings file"),
  "Liverary also reads any files included by this file.": msg(
    "Liverary also reads any files included by this file.",
  ),
  "Choose a different file…": msg("Choose a different file…"),
  "Remove shortcut…": msg("Remove shortcut…"),
  "Backup:": msg("Backup:"),
  "Manual setup": msg("Manual setup"),
  Copied: msg("Copied"),
  "Copy shortcut": msg("Copy shortcut"),
  "Turn capture off in Liverary to stop it. Remove the shortcut from": msg(
    "Turn capture off in Liverary to stop it. Remove the shortcut from",
  ),
  "I've added the shortcut": msg("I've added the shortcut"),
  "Manage usage": msg("Manage usage"),
  "Your ChatGPT plan is connected": msg("Your ChatGPT plan is connected"),
  "Eligible usage in Liverary uses your ChatGPT plan. Manage your shared usage and any credit settings in ChatGPT.":
    msg(
      "Eligible usage in Liverary uses your ChatGPT plan. Manage your shared usage and any credit settings in ChatGPT.",
    ),
  Details: msg({ context: "settingsCopy.ts" })`Details`,
  "Could not copy diagnostics": msg("Could not copy diagnostics"),
  "What to try": msg("What to try"),
  "More info": msg("More info"),
  "Retry now": msg("Retry now"),
  "Copy diagnostics": msg("Copy diagnostics"),
  Database: msg("Database"),
  "Reclaim freed database space": msg("Reclaim freed database space"),
  Dismiss: msg("Dismiss"),
  "Add device host": msg("Add device host"),
  "Edit device host": msg("Edit device host"),
  "Hosts on the same machine are skipped.": msg("Hosts on the same machine are skipped."),
  "SSH target": msg("SSH target"),
  "user@host or SSH alias": msg("user@host or SSH alias"),
  "SSH options": msg("SSH options"),
  "Identity file": msg("Identity file"),
  "SSH config default": msg("SSH config default"),
  "Optional. Resolved separately on each environment.": msg(
    "Optional. Resolved separately on each environment.",
  ),
  "Test connection": msg("Test connection"),
  "Already available locally": msg("Already available locally"),
  Failed: msg("Failed"),
  Connected: msg("Connected"),
  "Show error": msg("Show error"),
  "Save host": msg("Save host"),
  Starting: msg("Starting"),
  "Device host not saved": msg("Device host not saved"),
  "Connected or already available locally on each selected environment.": msg(
    "Connected or already available locally on each selected environment.",
  ),
  Edit: msg("Edit"),
  More: msg("More"),
  "Simulators and emulators installed on each environment's own machine.": msg(
    "Simulators and emulators installed on each environment's own machine.",
  ),
  "Simulators and emulators installed on this environment's machine.": msg(
    "Simulators and emulators installed on this environment's machine.",
  ),
  "Testing connection": msg("Testing connection"),
  "Can't connect": msg("Can't connect"),
  "Add source": msg("Add source"),
  "Machine over SSH": msg("Machine over SSH"),
  "Simlock pool (alpha)": msg("Simlock pool (alpha)"),
  available: msg("available"),
  "not available": msg("not available"),
  "Not available": msg("Not available"),
  "Not set up on this machine.": msg("Not set up on this machine."),
  "Copied trace ID": msg("Copied trace ID"),
  "Copy trace ID": msg("Copy trace ID"),
  "Copy full trace ID": msg("Copy full trace ID"),
  Memory: msg("Memory"),
  Type: msg("Type"),
  Kill: msg("Kill"),
  "No live descendant processes found.": msg("No live descendant processes found."),
  Avg: msg("Avg"),
  "Process history period": msg("Process history period"),
  Process: msg("Process"),
  "CPU Time": msg("CPU Time"),
  Current: msg({ context: "settingsCopy.ts" })`Current`,
  Average: msg("Average"),
  Peak: msg("Peak"),
  "Max Mem": msg("Max Mem"),
  "Could not confirm signal": msg("Could not confirm signal"),
  "Process already exited": msg("Process already exited"),
  "The process is not a child of the Liverary server. It might already have exited.": msg(
    "The process is not a child of the Liverary server. It might already have exited.",
  ),
  "Connect an environment to see diagnostics.": msg("Connect an environment to see diagnostics."),
  "Checking diagnostics access…": msg("Checking diagnostics access…"),
  "Live Processes": msg("Live Processes"),
  "Refresh process diagnostics": msg("Refresh process diagnostics"),
  "Child Processes": msg("Child Processes"),
  "Total CPU across live child processes of the current server process. The desktop shell and other parent processes are not included.":
    msg(
      "Total CPU across live child processes of the current server process. The desktop shell and other parent processes are not included.",
    ),
  "Total resident memory across live child processes of the current server process. The desktop shell and other parent processes are not included.":
    msg(
      "Total resident memory across live child processes of the current server process. The desktop shell and other parent processes are not included.",
    ),
  "Server PID": msg("Server PID"),
  "Loading live processes...": msg("Loading live processes..."),
  "Resource History": msg("Resource History"),
  "Refresh resource history": msg("Refresh resource history"),
  "Approximate active CPU time for the Liverary server root process and its descendants during the selected window. It grows only while sampled processes use CPU and older samples leave as the window moves.":
    msg(
      "Approximate active CPU time for the Liverary server root process and its descendants during the selected window. It grows only while sampled processes use CPU and older samples leave as the window moves.",
    ),
  Samples: msg("Samples"),
  "In-memory process samples retained by the server. The server samples only while diagnostics is open, and this resets when the server restarts.":
    msg(
      "In-memory process samples retained by the server. The server samples only while diagnostics is open, and this resets when the server restarts.",
    ),
  Interval: msg("Interval"),
  Processes: msg("Processes"),
  "Collecting process resource samples...": msg("Collecting process resource samples..."),
  "No process resource samples found for this window.": msg(
    "No process resource samples found for this window.",
  ),
  "Trace Diagnostics": msg("Trace Diagnostics"),
  "Open logs folder": msg("Open logs folder"),
  "Refresh trace diagnostics": msg("Refresh trace diagnostics"),
  Spans: msg("Spans"),
  "Slow Spans": msg("Slow Spans"),
  "Spans at or above the configured slow-span threshold.": msg(
    "Spans at or above the configured slow-span threshold.",
  ),
  "Parse Errors": msg("Parse Errors"),
  "Latest Failures": msg("Latest Failures"),
  "Loading failures...": msg("Loading failures..."),
  "No failed spans found.": msg("No failed spans found."),
  "Most Common Failures": msg("Most Common Failures"),
  "Loading failure groups...": msg("Loading failure groups..."),
  "No repeated failures found.": msg("No repeated failures found."),
  "Slowest Spans": msg("Slowest Spans"),
  "Loading slow spans...": msg("Loading slow spans..."),
  "No spans found.": msg("No spans found."),
  "Span Logs": msg("Span Logs"),
  Time: msg("Time"),
  Level: msg("Level"),
  Span: msg("Span"),
  Message: msg("Message"),
  Trace: msg("Trace"),
  "Loading recent logs...": msg("Loading recent logs..."),
  "No warnings or errors found.": msg("No warnings or errors found."),
  "Top Span Names": msg("Top Span Names"),
  "Loading span names...": msg("Loading span names..."),
  "Add Expo host": msg("Add Expo host"),
  "Edit Expo host": msg("Edit Expo host"),
  "The environment's server signs in to Expo and starts the sessions. Without a token here it uses EXPO_TOKEN, then its eas login.":
    msg(
      "The environment's server signs in to Expo and starts the sessions. Without a token here it uses EXPO_TOKEN, then its eas login.",
    ),
  "Clear access token": msg("Clear access token"),
  "Checking the Expo account…": msg("Checking the Expo account…"),
  "Check the Expo account before choosing a project.": msg(
    "Check the Expo account before choosing a project.",
  ),
  "Check account": msg("Check account"),
  "Expo project": msg("Expo project"),
  "From the thread's project": msg("From the thread's project"),
  "Sessions bill the project's Expo account. \"From the thread's project\" reads extra.eas.projectId from the project's app config.":
    msg(
      "Sessions bill the project's Expo account. \"From the thread's project\" reads extra.eas.projectId from the project's app config.",
    ),
  "Expo Simulators needs a paid Expo account. A session runs for up to 115 minutes and stops early when it is idle for the idle minutes, so idle minutes must be less than session minutes.":
    msg(
      "Expo Simulators needs a paid Expo account. A session runs for up to 115 minutes and stops early when it is idle for the idle minutes, so idle minutes must be less than session minutes.",
    ),
  Icon: msg("Icon"),
  "In use": msg("In use"),
  "Remove route": msg("Remove route"),
  "Tab size for you and agents. Fill fits the panel; other sizes show the device toolbar.": msg(
    "Tab size for you and agents. Fill fits the panel; other sizes show the device toolbar.",
  ),
  "default browser viewport": msg("default browser viewport"),
  "Fill panel": msg("Fill panel"),
  Responsive: msg("Responsive"),
  "Default viewport width": msg("Default viewport width"),
  "Default viewport height": msg("Default viewport height"),
  Rotate: msg("Rotate"),
  "Page zoom applied to new browser tabs.": msg("Page zoom applied to new browser tabs."),
  "default browser zoom": msg("default browser zoom"),
  "The color scheme pages are told to prefer. System follows your OS setting.": msg(
    "The color scheme pages are told to prefer. System follows your OS setting.",
  ),
  "default browser appearance": msg("default browser appearance"),
  "Show pressed keys and shortcuts in new recordings. Password fields are excluded.": msg(
    "Show pressed keys and shortcuts in new recordings. Password fields are excluded.",
  ),
  "Highlight mouse presses and held buttons in new recordings.": msg(
    "Highlight mouse presses and held buttons in new recordings.",
  ),
  "Maximum recording rate. 30 fps saves CPU and storage; 60 fps is smoother.": msg(
    "Maximum recording rate. 30 fps saves CPU and storage; 60 fps is smoother.",
  ),
  "browser recording frame rate": msg("browser recording frame rate"),
  "Where links in the chat and terminal open. Hold ⌘ or Ctrl while clicking a link to open it in your default browser either way.":
    msg(
      "Where links in the chat and terminal open. Hold ⌘ or Ctrl while clicking a link to open it in your default browser either way.",
    ),
  "link target": msg("link target"),
  "What the address bar searches when you type something that isn't a URL.": msg(
    "What the address bar searches when you type something that isn't a URL.",
  ),
  "search engine": msg("search engine"),
  "Use %s where the search terms go.": msg("Use %s where the search terms go."),
  "Enter an http or https URL containing %s. Searches use DuckDuckGo until then.": msg(
    "Enter an http or https URL containing %s. Searches use DuckDuckGo until then.",
  ),
  "Clicking a pull request link opens it in Liverary. Turn off to open pull request links like any other link, on your git host.":
    msg(
      "Clicking a pull request link opens it in Liverary. Turn off to open pull request links like any other link, on your git host.",
    ),
  "open pull requests in Liverary": msg("open pull requests in Liverary"),
  "Open pull requests in Liverary": msg("Open pull requests in Liverary"),
  "Device settings not saved on all environments": msg(
    "Device settings not saved on all environments",
  ),
  "Updating…": msg("Updating…"),
  "Check versions": msg("Check versions"),
  "Device hub": msg("Device hub"),
  "Agent device access": msg("Agent device access"),
  "Allow agents in this project to use the shared browser. Applies when the agent session next starts.":
    msg(
      "Allow agents in this project to use the shared browser. Applies when the agent session next starts.",
    ),
  "Allow agents to use the shared browser. Projects can override it.": msg(
    "Allow agents to use the shared browser. Projects can override it.",
  ),
  "Computer control": msg("Computer control"),
  "Agent computer access": msg("Agent computer access"),
  "Allow agents to inspect and control desktop apps in the local Windows environment. Applies when the agent session next starts. WSL and remote environments are not supported.":
    msg(
      "Allow agents to inspect and control desktop apps in the local Windows environment. Applies when the agent session next starts. WSL and remote environments are not supported.",
    ),
  "default computer access": msg("default computer access"),
  "Show the floating preview when an agent opens a browser or device unless the agent says otherwise.":
    msg(
      "Show the floating preview when an agent opens a browser or device unless the agent says otherwise.",
    ),
  "auto-show floating preview": msg("auto-show floating preview"),
  "You're not connected to a server yet.": msg("You're not connected to a server yet."),
  "Profiles separate cookies and logins. Incognito data is cleared when the app closes.": msg(
    "Profiles separate cookies and logins. Incognito data is cleared when the app closes.",
  ),
  "Add profile": msg("Add profile"),
  "Blank profile": msg("Blank profile"),
  "You’ve reached the profile limit": msg("You’ve reached the profile limit"),
  "Looking for browsers…": msg("Looking for browsers…"),
  "No supported browsers found": msg("No supported browsers found"),
  "Connect to an environment to import cookies": msg("Connect to an environment to import cookies"),
  "Clear cookies and cache": msg("Clear cookies and cache"),
  "Remove profile and data": msg("Remove profile and data"),
  "Connect to an environment to clear profile data": msg(
    "Connect to an environment to clear profile data",
  ),
  "Checking environments…": msg("Checking environments…"),
  "Its cookies and logins are deleted. Desktop tabs already open in this profile stay open until you close them; server browser tabs close now.":
    msg(
      "Its cookies and logins are deleted. Desktop tabs already open in this profile stay open until you close them; server browser tabs close now.",
    ),
  "Connect to an environment to remove this profile and its data.": msg(
    "Connect to an environment to remove this profile and its data.",
  ),
  "Removing…": msg("Removing…"),
  "Remove profile": msg("Remove profile"),
  "You are signed out of its sites. Server browser tabs open in this profile close now.": msg(
    "You are signed out of its sites. Server browser tabs open in this profile close now.",
  ),
  "Clear data": msg("Clear data"),
  "Could not open System Settings": msg("Could not open System Settings"),
  "Open Privacy & Security → Full Disk Access manually.": msg(
    "Open Privacy & Security → Full Disk Access manually.",
  ),
  "Agent access": msg("Agent access"),
  Browsing: msg("Browsing"),
  Recordings: msg("Recordings"),
  Beta: msg("Beta"),
  "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.":
    msg(
      "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.",
    ),
  ". An alpha that may change or break. Liverary never installs Simlock.": msg(
    ". An alpha that may change or break. Liverary never installs Simlock.",
  ),
  "Simlock device hosts": msg("Simlock device hosts"),
  "What agents here may do there": msg("What agents here may do there"),
  "An agent never gets more access there than its own mode here. Below full access, it can change only threads this link started, not that machine's own threads, projects or settings.":
    msg(
      "An agent never gets more access there than its own mode here. Below full access, it can change only threads this link started, not that machine's own threads, projects or settings.",
    ),
  "unlink environment": msg("unlink environment"),
  "link environment": msg("link environment"),
  Linked: msg("Linked"),
  "Not connected": msg("Not connected"),
  "Another address…": msg("Another address…"),
  Prefer: msg("Prefer"),
  Normal: msg({ context: "settingsCopy.ts" })`Normal`,
  "Less often": msg("Less often"),
  "Manual only": msg("Manual only"),
  "Automatically balance load": msg("Automatically balance load"),
  "New threads in shared projects start on the machine with the most free CPU and memory, weighted by each machine's preference.":
    msg(
      "New threads in shared projects start on the machine with the most free CPU and memory, weighted by each machine's preference.",
    ),
  "The license manifest could not load.": msg("The license manifest could not load."),
  "The license manifest took too long to load.": msg("The license manifest took too long to load."),
  "Project source": msg("Project source"),
  "Search open-source licenses": msg("Search open-source licenses"),
  "Search licenses": msg("Search licenses"),
  "Open-source notices are unavailable": msg("Open-source notices are unavailable"),
  "Third-party notices": msg("Third-party notices"),
  "No licenses match that search.": msg("No licenses match that search."),
  "Loading open-source notices…": msg("Loading open-source notices…"),
  "Replay panel animation preview": msg("Replay panel animation preview"),
  Repositories: msg("Repositories"),
  "Choose project icon": msg("Choose project icon"),
  "Could not open image picker": msg("Could not open image picker"),
  "Search image files…": msg("Search image files…"),
  "Choose an icon, emoji, or monogram.": msg("Choose an icon, emoji, or monogram."),
  "Icon type": msg("Icon type"),
  Icons: msg("Icons"),
  Emoji: msg("Emoji"),
  Monogram: msg("Monogram"),
  Color: msg("Color"),
  "Icon color": msg("Icon color"),
  "Search Lucide icons": msg("Search Lucide icons"),
  "Search all Lucide icons": msg("Search all Lucide icons"),
  "No icons found.": msg("No icons found."),
  Letters: msg("Letters"),
  "One or two letters or numbers.": msg("One or two letters or numbers."),
  "Or paste any emoji": msg("Or paste any emoji"),
  "Custom emoji": msg("Custom emoji"),
  "Paste an emoji": msg("Paste an emoji"),
  "Save icon": msg("Save icon"),
  "Show all environments": msg("Show all environments"),
  "Choose a project to manage its name, icon, checkouts and actions.": msg(
    "Choose a project to manage its name, icon, checkouts and actions.",
  ),
  "Provider sign-in terminal": msg("Provider sign-in terminal"),
  "Read PRs": msg("Read PRs"),
  "Read and act": msg("Read and act"),
  "Machines you trust here can read PR data through each other's source control access. Enable both machines. Read and act may use broader permissions than the machine that owns them. This applies only to this device.":
    msg(
      "Machines you trust here can read PR data through each other's source control access. Enable both machines. Read and act may use broader permissions than the machine that owns them. This applies only to this device.",
    ),
  "Could not save pull request routing permission": msg(
    "Could not save pull request routing permission",
  ),
  "Waiting for sample": msg("Waiting for sample"),
  Updated: msg("Updated"),
  process: msg("Process"),
  processes: msg("Process"),
  Read: msg("Read"),
  Write: msg("Write"),
  "Available when this page runs inside the desktop app.": msg(
    "Available when this page runs inside the desktop app.",
  ),
  "Desktop only": msg("Desktop only"),
  "Resource history period": msg("Resource history period"),
  "CPU average": msg("CPU average"),
  "I/O reads": msg("I/O reads"),
  "I/O writes": msg("I/O writes"),
  "CPU peak": msg("CPU peak"),
  Category: msg("Category"),
  "Read/s": msg("Read/s"),
  "Write/s": msg("Write/s"),
  "Read Total": msg("Read Total"),
  "Write Total": msg("Write Total"),
  "Waiting for the native process monitor.": msg("Waiting for the native process monitor."),
  "Peak CPU": msg("Peak CPU"),
  "Peak Mem": msg("Peak Mem"),
  "No retained process samples in this window.": msg("No retained process samples in this window."),
  Component: msg("Component"),
  Operation: msg("Operation"),
  "Logical Read": msg("Logical Read"),
  "Logical Write": msg("Logical Write"),
  Count: msg("Count"),
  "No instrumented application I/O has been recorded yet.": msg(
    "No instrumented application I/O has been recorded yet.",
  ),
  "Could not restart resource monitor": msg("Could not restart resource monitor"),
  "The resource monitor retry failed.": msg("The resource monitor retry failed."),
  "Resource monitor": msg("Resource monitor"),
  Native: msg("Native"),
  "Refresh resource telemetry": msg("Refresh resource telemetry"),
  "Refresh telemetry snapshot": msg("Refresh telemetry snapshot"),
  "Liverary system footprint": msg("Liverary system footprint"),
  "Live native counters for the server, providers, terminals, desktop processes, and the monitor itself.":
    msg(
      "Live native counters for the server, providers, terminals, desktop processes, and the monitor itself.",
    ),
  "Current CPU": msg("Current CPU"),
  "Resident memory": msg("Resident memory"),
  "Process count": msg("Process count"),
  "Read throughput": msg("Read throughput"),
  "Write throughput": msg("Write throughput"),
  "CPU speed limit": msg("CPU speed limit"),
  "Backend + agents": msg("Backend + agents"),
  Desktop: msg("Desktop"),
  "Monitor overhead": msg("Monitor overhead"),
  "Host & collection": msg("Host & collection"),
  "Retry monitor": msg("Retry monitor"),
  "Host state": msg("Host state"),
  "Power source": msg("Power source"),
  "Low power mode": msg("Low power mode"),
  Idle: msg({ context: "settingsCopy.ts" })`Idle`,
  Session: msg("Session"),
  Thermal: msg("Thermal"),
  "Desktop host signals not connected": msg("Desktop host signals not connected"),
  "Power, idle, lock, and thermal state are supplied by the desktop host. Process telemetry remains fully active in this browser session.":
    msg(
      "Power, idle, lock, and thermal state are supplied by the desktop host. Process telemetry remains fully active in this browser session.",
    ),
  "Collection health": msg("Collection health"),
  "Native process monitor": msg("Native process monitor"),
  "Electron main process": msg("Electron main process"),
  "Collection time": msg("Collection time"),
  "Process scan": msg("Process scan"),
  Inaccessible: msg("Inaccessible"),
  Sidecar: msg("Sidecar"),
  Restarts: msg("Restarts"),
  "Waiting for collector health.": msg("Waiting for collector health."),
  "Resource timeline": msg("Resource timeline"),
  "Live process tree": msg("Live process tree"),
  "Instrumented application I/O": msg("Instrumented application I/O"),
  "Logical bytes by operation": msg("Logical bytes by operation"),
  "Native counters identify which process is reading or writing. These application-level counters identify known Liverary operations so process spikes can be correlated with specific persistence and logging paths.":
    msg(
      "Native counters identify which process is reading or writing. These application-level counters identify known Liverary operations so process spikes can be correlated with specific persistence and logging paths.",
    ),
  "Could not copy trace ID": msg("Could not copy trace ID"),
  Routes: msg("Routes"),
  Update: msg("Update"),
  "Client not supported": msg("Client not supported"),
  "Switch off": msg("Switch off"),
  "Switch on": msg("Switch on"),
  "Hide routes": msg("Hide routes"),
  "Copy MCP URL": msg("Copy MCP URL"),
  "Remove from this device…": msg("Remove from this device…"),
  "Agent activity enabled": msg("Agent activity enabled"),
  "Agent activity disabled": msg("Agent activity disabled"),
  "To edit these settings, pair this connection with both View relay and Manage relay permissions.":
    msg(
      "To edit these settings, pair this connection with both View relay and Manage relay permissions.",
    ),
  "No saved remote environments": msg("No saved remote environments"),
  "Click “Add environment” to pair another environment.": msg(
    "Click “Add environment” to pair another environment.",
  ),
  "Invalid age limit": msg("Invalid age limit"),
  "Invalid webhook settings": msg("Invalid webhook settings"),
  "Coalesce window must be whole seconds from 10 to 3600.": msg(
    "Coalesce window must be whole seconds from 10 to 3600.",
  ),
  Filters: msg("Filters"),
  "Run only when every filter matches. Other requests are logged as filtered. Separate “is one of” values with commas; a value can't contain a comma.":
    msg(
      "Run only when every filter matches. Other requests are logged as filtered. Separate “is one of” values with commas; a value can't contain a comma.",
    ),
  "Add filter": msg("Add filter"),
  "New task": msg("New task"),
  "Unavailable selection": msg("Unavailable selection"),
  "No environments available": msg("No environments available"),
  "Connect an environment to manage scheduled tasks.": msg(
    "Connect an environment to manage scheduled tasks.",
  ),
  "Task unavailable": msg("Task unavailable"),
  "No scheduled tasks": msg("No scheduled tasks"),
  "No tasks match this environment and project selection.": msg(
    "No tasks match this environment and project selection.",
  ),
  "Environment disconnected": msg({ context: "settingsCopy.ts" })`Environment disconnected`,
  "Could not load scheduled tasks": msg("Could not load scheduled tasks"),
  "Loading scheduled tasks…": msg("Loading scheduled tasks…"),
  "scheduled task enabled": msg("scheduled task enabled"),
  "scheduled task run now": msg("scheduled task run now"),
  "scheduled task delete": msg("scheduled task delete"),
  "Could not update scheduled task": msg("Could not update scheduled task"),
  Paused: msg("Paused"),
  Listening: msg("Listening"),
  "This status tracks request delivery. Check the conversation for the agent's result.": msg(
    "This status tracks request delivery. Check the conversation for the agent's result.",
  ),
  "This date and time use this device's time zone.": msg(
    "This date and time use this device's time zone.",
  ),
  "Times and weekdays follow the environment's time zone. Runs more than 10 minutes late are skipped.":
    msg(
      "Times and weekdays follow the environment's time zone. Runs more than 10 minutes late are skipped.",
    ),
  "Not scheduled": msg("Not scheduled"),
  Deliveries: msg("Deliveries"),
  "Run now": msg("Run now"),
  "Recent requests to this task's webhook URL.": msg("Recent requests to this task's webhook URL."),
  "Loading delivery…": msg("Loading delivery…"),
  "Signature verified": msg("Signature verified"),
  "Scheduled run": msg("Scheduled run"),
  "Run scheduled when the window closes; no run started yet.": msg(
    "Run scheduled when the window closes; no run started yet.",
  ),
  "No prompt is recorded for this request.": msg("No prompt is recorded for this request."),
  Headers: msg("Headers"),
  Query: msg("Query"),
  "Body (truncated)": msg("Body (truncated)"),
  Body: msg("Body"),
  "(empty)": msg("(empty)"),
  "Loading deliveries…": msg("Loading deliveries…"),
  "No requests yet.": msg("No requests yet."),
  "scheduled task rotate webhook token": msg("scheduled task rotate webhook token"),
  "The URL appears after you save.": msg("The URL appears after you save."),
  "Could not rotate webhook URL": msg("Could not rotate webhook URL"),
  "Webhook URL": msg("Webhook URL"),
  Copy: msg("Copy"),
  Destination: msg("Destination"),
  "Each run starts a new thread with the workspace and model below.": msg(
    "Each run starts a new thread with the workspace and model below.",
  ),
  "Each run continues this conversation, in its workspace and with its current model.": msg(
    "Each run continues this conversation, in its workspace and with its current model.",
  ),
  "scheduled task upsert": msg("scheduled task upsert"),
  "Edit task": msg("Edit task"),
  "Reconnect this environment before saving.": msg("Reconnect this environment before saving."),
  "Runs on": msg("Runs on"),
  "This scheduled task no longer exists.": msg("This scheduled task no longer exists."),
  "e.g. Check for Sentry issues": msg("e.g. Check for Sentry issues"),
  "Select a project": msg("Select a project"),
  "Create a new worktree": msg("Create a new worktree"),
  "Use the project checkout": msg("Use the project checkout"),
  "Use a specific checkout": msg("Use a specific checkout"),
  "Base branch": msg("Base branch"),
  "Checkout path": msg("Checkout path"),
  Prompt: msg("Prompt"),
  "What should the agent do each time this runs?": msg(
    "What should the agent do each time this runs?",
  ),
  "This task uses a legacy interval below one minute. Saving updates it to at least one minute.":
    msg(
      "This task uses a legacy interval below one minute. Saving updates it to at least one minute.",
    ),
  Schedule: msg("Schedule"),
  "Schedule type": msg({ context: "settingsCopy.ts" })`Schedule type`,
  "At a time": msg("At a time"),
  "Every interval": msg("Every interval"),
  "Skip requests older than": msg("Skip requests older than"),
  "Run every request": msg("Run every request"),
  "Coalesce key": msg("Coalesce key"),
  "Coalesce window": msg("Coalesce window"),
  "Require signature": msg("Require signature"),
  "Reject requests without a valid HMAC-SHA256 signature of the body.": msg(
    "Reject requests without a valid HMAC-SHA256 signature of the body.",
  ),
  Header: msg("Header"),
  Prefix: msg("Prefix"),
  Encoding: msg("Encoding"),
  Secret: msg("Secret"),
  Unchanged: msg("Unchanged"),
  "Shared secret": msg("Shared secret"),
  "Run at": msg("Run at"),
  "Days to run": msg("Days to run"),
  "Run every": msg("Run every"),
  minutes: msg("Minutes"),
  Enabled: msg("Enabled"),
  "Disabled tasks stay saved but do not run.": msg("Disabled tasks stay saved but do not run."),
  "Save task": msg("Save task"),
  "Create task": msg("Create task"),
  "This environment does not support this setting. Update Liverary on it.": msg(
    "This environment does not support this setting. Update Liverary on it.",
  ),
  "The save failed. Try reconnecting and saving again.": msg({
    context: "settingsCopy.ts",
  })`The save failed. Try reconnecting and saving again.`,
  "Add a 1Password provider": msg("Add a 1Password provider"),
  Personal: msg({ context: "settingsCopy.ts" })`Personal`,
  "The account shorthand, sign-in address without https://, or ID that op account list shows.": msg(
    "The account shorthand, sign-in address without https://, or ID that op account list shows.",
  ),
  "Save changes": msg("Save changes"),
  Value: msg("Value"),
  "Update Liverary on": msg("Update Liverary on"),
  "to manage its secret providers.": msg("to manage its secret providers."),
  "Connect an environment to manage the secret providers its provider variables read from.": msg(
    "Connect an environment to manage the secret providers its provider variables read from.",
  ),
  "No secret providers configured.": msg("No secret providers configured."),
  "Add a 1Password account, then pick it as the source of a provider variable.": msg(
    "Add a 1Password account, then pick it as the source of a provider variable.",
  ),
  "Remove provider": msg("Remove provider"),
  "These permissions apply to your active route. Other routes may have different permissions.": msg(
    "These permissions apply to your active route. Other routes may have different permissions.",
  ),
  "These permissions apply to this client’s current connection.": msg(
    "These permissions apply to this client’s current connection.",
  ),
  Allowed: msg("Allowed"),
  "Not granted": msg("Not granted"),
  "Terminal font preview": msg("Terminal font preview"),
  "Red & green": msg("Red & green"),
  "Add Simlock host": msg("Add Simlock host"),
  "Edit Simlock host": msg("Edit Simlock host"),
  "Each selected environment's server leases devices from your Simlock gateway with its own agent token, and releases them when they close.":
    msg(
      "Each selected environment's server leases devices from your Simlock gateway with its own agent token, and releases them when they close.",
    ),
  "The environment's server leases devices from your Simlock gateway and releases them when they close.":
    msg(
      "The environment's server leases devices from your Simlock gateway and releases them when they close.",
    ),
  "Gateway URL": msg("Gateway URL"),
  "Agent token": msg("Agent token"),
  "A lease ends after the lease minutes even while in use.": msg(
    "A lease ends after the lease minutes even while in use.",
  ),
  "Clear agent token": msg("Clear agent token"),
  "Could not check this shortcut.": msg("Could not check this shortcut."),
  "Updating capture settings…": msg("Updating capture settings…"),
  "Enable snapshots": msg("Enable snapshots"),
  "Include text and controls when the app makes them available.": msg(
    "Include text and controls when the app makes them available.",
  ),
  "Include app text in snapshots": msg("Include app text in snapshots"),
  "Choose a window to capture from any app.": msg("Choose a window to capture from any app."),
  "Capture the window you're using without switching apps.": msg(
    "Capture the window you're using without switching apps.",
  ),
  "Change shortcut": msg("Change shortcut"),
  "Shortcut permissions": msg("Shortcut permissions"),
  "Choose the sound played when capture starts.": msg(
    "Choose the sound played when capture starts.",
  ),
  Whoosh: msg("Whoosh"),
  "(Default)": msg("(Default)"),
  Click: msg("Click"),
  "Play Whoosh": msg("Play Whoosh"),
  "Play Click": msg("Play Click"),
  "Show a gentle cue on the captured window.": msg("Show a gentle cue on the captured window."),
  "Flash captured window": msg("Flash captured window"),
  "Animate captured windows into your draft.": msg("Animate captured windows into your draft."),
  "Animate snapshots": msg("Animate snapshots"),
  Access: msg("Access"),
  "Install the extension": msg("Install the extension"),
  "The Liverary GNOME extension lets you capture other windows and bring them into your draft. Sign out once after installing.":
    msg(
      "The Liverary GNOME extension lets you capture other windows and bring them into your draft. Sign out once after installing.",
    ),
  "Extension installed": msg("Extension installed"),
  "Save your work, then sign out and back in. Your setup will be waiting here.": msg(
    "Save your work, then sign out and back in. Your setup will be waiting here.",
  ),
  "Update the extension": msg("Update the extension"),
  "Install the update, then sign out and back in.": msg(
    "Install the update, then sign out and back in.",
  ),
  "Allow GNOME extensions": msg("Allow GNOME extensions"),
  "Open GNOME Extensions and turn on extensions, then check again.": msg(
    "Open GNOME Extensions and turn on extensions, then check again.",
  ),
  "Enable the extension": msg("Enable the extension"),
  "Enable Liverary SnapShots to start capturing windows.": msg(
    "Enable Liverary SnapShots to start capturing windows.",
  ),
  "Capture is ready": msg("Capture is ready"),
  "Next, choose your shortcut.": msg("Next, choose your shortcut."),
  "Automatic capture isn't available": msg("Automatic capture isn't available"),
  "Use Take snapshot from the command palette to choose a window.": msg(
    "Use Take snapshot from the command palette to choose a window.",
  ),
  "Couldn't set up the extension": msg("Couldn't set up the extension"),
  "Check Liverary SnapShots in GNOME Extensions, then try again.": msg(
    "Check Liverary SnapShots in GNOME Extensions, then try again.",
  ),
  "Let's try that again": msg("Let's try that again"),
  "Couldn't check snapshots. Try again to continue.": msg(
    "Couldn't check snapshots. Try again to continue.",
  ),
  "Check capture access": msg("Check capture access"),
  "The extension isn't ready yet. Try again in a moment.": msg(
    "The extension isn't ready yet. Try again in a moment.",
  ),
  "Let's fix capture access": msg("Let's fix capture access"),
  "Try reinstalling the capture helper, then check again.": msg(
    "Try reinstalling the capture helper, then check again.",
  ),
  "Update the capture helper": msg("Update the capture helper"),
  "Allow snapshots": msg("Allow snapshots"),
  "Liverary's capture helper lets you capture other apps and return to your draft. It's included with Liverary.":
    msg(
      "Liverary's capture helper lets you capture other apps and return to your draft. It's included with Liverary.",
    ),
  "Choose a window each time": msg("Choose a window each time"),
  "Your desktop doesn't support automatic capture. You'll choose the window to capture instead.":
    msg(
      "Your desktop doesn't support automatic capture. You'll choose the window to capture instead.",
    ),
  "Your desktop may ask for permission when you first capture.": msg(
    "Your desktop may ask for permission when you first capture.",
  ),
  "Test a snapshot of the current window. If macOS asks to bypass its window picker, choose Allow. The test image is discarded.":
    msg(
      "Test a snapshot of the current window. If macOS asks to bypass its window picker, choose Allow. The test image is discarded.",
    ),
  "Allow each permission, then continue.": msg("Allow each permission, then continue."),
  "Allow access when prompted to start capturing windows.": msg(
    "Allow access when prompted to start capturing windows.",
  ),
  "Set up snapshots": msg("Set up snapshots"),
  "Screen Recording": msg("Screen Recording"),
  "Capture the window you're using.": msg("Capture the window you're using."),
  Accessibility: msg("Accessibility"),
  "Include text and controls from the captured app.": msg(
    "Include text and controls from the captured app.",
  ),
  "Optional. Include text and controls from the captured app.": msg(
    "Optional. Include text and controls from the captured app.",
  ),
  "Reinstall helper": msg("Reinstall helper"),
  "Capture needs attention. Go back to check access.": msg(
    "Capture needs attention. Go back to check access.",
  ),
  "Couldn't finish this step. Try again or check Advanced for help.": msg(
    "Couldn't finish this step. Try again or check Advanced for help.",
  ),
  "Included with Liverary. No download needed.": msg("Included with Liverary. No download needed."),
  "Disable extension": msg("Disable extension"),
  "Remove capture helper": msg("Remove capture helper"),
  "Installing…": msg("Installing…"),
  "Check again": msg("Check again"),
  "Update helper": msg("Update helper"),
  "Install helper": msg("Install helper"),
  "Enabling…": msg("Enabling…"),
  "Working…": msg("Working…"),
  "Update extension": msg("Update extension"),
  "Install extension": msg("Install extension"),
  "Enable extension": msg("Enable extension"),
  "Test capture and continue": msg("Test capture and continue"),
  "Allow capture": msg("Allow capture"),
  "Save and finish": msg("Save and finish"),
  "Choices in every snooze menu, listed soonest first. Weekdays mean the next one after today.":
    msg(
      "Choices in every snooze menu, listed soonest first. Weekdays mean the next one after today.",
    ),
  "snooze options": msg("snooze options"),
  "Menus offer only Custom…": msg("Menus offer only Custom…"),
  "Add option": msg("Add option"),
  "Up to": msg("Up to"),
  at: msg("Time"),
  Decrease: msg("Decrease"),
  Amount: msg("Amount"),
  Increase: msg("Increase"),
  Unit: msg("Unit"),
  "Hidden account": msg("Hidden account"),
  Active: msg("Active"),
  account: msg("account"),
  "Use active login": msg("Use active login"),
  "Sign in with GitHub": msg("Sign in with GitHub"),
  "Copy code & open GitHub": msg("Copy code & open GitHub"),
  "Reaches repositories in accounts and organizations that installed the app.": msg(
    "Reaches repositories in accounts and organizations that installed the app.",
  ),
  "Install on an organization": msg("Install on an organization"),
  "Manage on GitHub": msg("Manage on GitHub"),
  "Status unknown": msg("Status unknown"),
  "Available.": msg("Available."),
  "Coming Soon": msg("Coming Soon"),
  "Server environment": msg("Server environment"),
  "Could not scan the server environment": msg("Could not scan the server environment"),
  "Nothing detected yet": msg("Nothing detected yet"),
  "Install Git on the server, add optional hosting integrations or credentials your workspace needs, then rescan.":
    msg(
      "Install Git on the server, add optional hosting integrations or credentials your workspace needs, then rescan.",
    ),
  Scan: msg("Scan"),
  "Or use your own credentials": msg("Or use your own credentials"),
  "Rescan server environment": msg("Rescan server environment"),
  "Rescan Git and hosting integrations": msg("Rescan Git and hosting integrations"),
  "Connect an environment to inspect its version control tools and hosting integrations.": msg(
    "Connect an environment to inspect its version control tools and hosting integrations.",
  ),
  "Source control providers": msg("Source control providers"),
  "Create a token": msg("Create a token"),
  "In each project, matches recent change descriptions and change request titles.": msg(
    "In each project, matches recent change descriptions and change request titles.",
  ),
  "Use Conventional Commit prefixes and keep change request text concise.": msg(
    "Use Conventional Commit prefixes and keep change request text concise.",
  ),
  "Use your instructions for change descriptions and change requests in every project.": msg(
    "Use your instructions for change descriptions and change requests in every project.",
  ),
  "Writing & review": msg("Writing & review"),
  "source control writing style": msg("source control writing style"),
  "Custom source control instructions for all selected environments": msg(
    "Custom source control instructions for all selected environments",
  ),
  "Write the instructions each selected environment should use.": msg(
    "Write the instructions each selected environment should use.",
  ),
  "Apply instructions to all": msg("Apply instructions to all"),
  "Write custom instructions for all": msg("Write custom instructions for all"),
  "Keep titles concise. Use short bullet points in descriptions.": msg(
    "Keep titles concise. Use short bullet points in descriptions.",
  ),
  "Custom source control writing instructions": msg("Custom source control writing instructions"),
  "Review guides": msg("Review guides"),
  "Connect an environment to choose its review guide model.": msg(
    "Connect an environment to choose its review guide model.",
  ),
  "Review guide model not saved": msg("Review guide model not saved"),
  "Use a separate review guide model": msg("Use a separate review guide model"),
  "Your preferences for review guides: what to show first, dwell on, or skip. The guide's format and coverage stay the same.":
    msg(
      "Your preferences for review guides: what to show first, dwell on, or skip. The guide's format and coverage stay the same.",
    ),
  "review guide instructions": msg("review guide instructions"),
  "Show service interfaces before implementations. Skip test files unless they change behavior. Keep summaries to two sentences.":
    msg(
      "Show service interfaces before implementations. Skip test files unless they change behavior. Keep summaries to two sentences.",
    ),
  "Use the repository's template for change request descriptions when available.": msg(
    "Use the repository's template for change request descriptions when available.",
  ),
  "change request templates": msg("change request templates"),
  "Connect an environment to choose its source control writer model.": msg(
    "Connect an environment to choose its source control writer model.",
  ),
  "Source control writer model not saved": msg("Source control writer model not saved"),
  "Use a separate source control writer model": msg("Use a separate source control writer model"),
  Traces: msg("Traces"),
  "Not checked": msg("Not checked"),
  "Timed out": msg("Timed out"),
  Unreachable: msg("Unreachable"),
  "Choose one environment to configure its telemetry exports.": msg(
    "Choose one environment to configure its telemetry exports.",
  ),
  "Send traces, metrics, and logs to an OTLP HTTP receiver. Restart the server to apply. Environment variables override these settings.":
    msg(
      "Send traces, metrics, and logs to an OTLP HTTP receiver. Restart the server to apply. Environment variables override these settings.",
    ),
  "Enter an HTTP or HTTPS endpoint, or leave empty to disable export.": msg(
    "Enter an HTTP or HTTPS endpoint, or leave empty to disable export.",
  ),
  Test: msg("Test"),
  Discard: msg("Discard"),
  "Choose a color": msg("Choose a color"),
  "Could not save your theme": msg("Could not save your theme"),
  "Browser storage is unavailable, so the change was not kept.": msg(
    "Browser storage is unavailable, so the change was not kept.",
  ),
  Foundation: msg("Foundation"),
  Background: msg("Background"),
  Surface: msg("Surface"),
  "Raised surface": msg("Raised surface"),
  Overlay: msg("Overlay"),
  Text: msg("Text"),
  "Muted text": msg("Muted text"),
  Border: msg("Border"),
  Input: msg("Input"),
  "Brand & content": msg("Brand & content"),
  "Subtle surface": msg("Subtle surface"),
  "Highlight surface": msg("Highlight surface"),
  Accent: msg("Accent"),
  Action: msg("Action"),
  "Message surface": msg("Message surface"),
  "Code surface": msg("Code surface"),
  "Search matches": msg("Search matches"),
  "Current match": msg("Current match"),
  Context: msg({ context: "settingsCopy.ts" })`Context`,
  "Sidebar background": msg("Sidebar background"),
  "Sidebar controls": msg("Sidebar controls"),
  "Sidebar selection": msg("Sidebar selection"),
  "Terminal background": msg("Terminal background"),
  Error: msg("Error"),
  Warning: msg("Warning"),
  "Theme name": msg("Theme name"),
  "e.g. Aurora": msg("e.g. Aurora"),
  "Theme appearance": msg("Theme appearance"),
  Colors: msg("Colors"),
  "Two colors, rest derived": msg("Two colors, rest derived"),
  "Filter colors": msg("Filter colors"),
  "Use advanced theme colors": msg("Use advanced theme colors"),
  "No matches.": msg("No matches."),
  "Select an element · Esc to cancel": msg("Select an element · Esc to cancel"),
  "Select a color below": msg("Select a color below"),
  "Cancel inspecting app colors": msg("Cancel inspecting app colors"),
  "Inspect app colors": msg("Inspect app colors"),
  Inspect: msg("Inspect"),
  "Cancel and clear the selection": msg("Cancel and clear the selection"),
  "Pick a color from the app": msg("Pick a color from the app"),
  "Expand the theme editor": msg("Expand the theme editor"),
  "Minimize the theme editor": msg("Minimize the theme editor"),
  "Close the theme editor": msg("Close the theme editor"),
  "Theme JSON": msg("Theme JSON"),
  "Add a theme": msg("Add a theme"),
  "or import a file": msg("or import a file"),
  "Reading…": msg("Reading…"),
  "Already installed": msg("Already installed"),
  "Update existing": msg("Update existing"),
  "Keep both": msg("Keep both"),
  "Theme file": msg("Theme file"),
  "Drop Liverary or VS Code .json files": msg("Drop Liverary or VS Code .json files"),
  "Most downloaded": msg("Most downloaded"),
  "Best rated": msg("Best rated"),
  Newest: msg("Newest"),
  "Most relevant": msg("Most relevant"),
  "Search community themes": msg("Search community themes"),
  "Find open-source themes from Open VSX.": msg("Find open-source themes from Open VSX."),
  "Search Open VSX themes": msg("Search Open VSX themes"),
  "Search themes...": msg("Search themes..."),
  Popular: msg("Popular"),
  Sort: msg("Sort"),
  "Sort themes": msg("Sort themes"),
  "Searching themes...": msg("Searching themes..."),
  "No supported open-source themes found": msg("No supported open-source themes found"),
  downloads: msg("Download"),
  "A community color theme for your editor.": msg("A community color theme for your editor."),
  "This replaces its installed variants, including any local edits. Variants no longer in the extension will be removed.":
    msg(
      "This replaces its installed variants, including any local edits. Variants no longer in the extension will be removed.",
    ),
  "Update theme": msg("Update theme"),
  "Choose what the thread details card shows. You can also right-click the card.": msg(
    "Choose what the thread details card shows. You can also right-click the card.",
  ),
  "thread details": msg("thread details"),
  "Appended to the prompt for new and regenerated thread titles.": msg(
    "Appended to the prompt for new and regenerated thread titles.",
  ),
  "thread title instructions": msg("thread title instructions"),
  "Keep titles to a few words. Lead with the main subject.": msg(
    "Keep titles to a few words. Lead with the main subject.",
  ),
  "No hubs configured.": msg("No hubs configured."),
  "CLI Proxy": msg("CLI Proxy"),
  "The hub's management key is deleted from this server. Its accounts leave the Limits view; the hub itself is untouched. Add it again with the URL and key to bring them back.":
    msg(
      "The hub's management key is deleted from this server. Its accounts leave the Limits view; the hub itself is untouched. Add it again with the URL and key to bring them back.",
    ),
  "Remove hub": msg("Remove hub"),
  "Failed to save project actions": msg("Failed to save project actions"),
  "Actions not saved": msg("Actions not saved"),
  "This connection cannot change environment settings.": msg(
    "This connection cannot change environment settings.",
  ),
  "Setting not saved": msg("Setting not saved"),
  "This connection lacks permission to change these settings.": msg(
    "This connection lacks permission to change these settings.",
  ),
  "Setting saved on some environments": msg("Setting saved on some environments"),
  "Change snapshot shortcut": msg("Change snapshot shortcut"),
  "Press shortcut…": msg("Press shortcut…"),
  "Choose shortcut": msg("Choose shortcut"),
  "Connect an environment to set up its providers.": msg(
    "Connect an environment to set up its providers.",
  ),
  "Restore device defaults": msg("Restore device defaults"),
  Reconnect: msg("Reconnect"),
  "Folder where new worktrees are created, on any drive, such as D:\\worktrees or ~/worktrees. Existing worktrees stay where they are. Leave empty to use the Liverary home folder.":
    msg(
      "Folder where new worktrees are created, on any drive, such as D:\\worktrees or ~/worktrees. Existing worktrees stay where they are. Leave empty to use the Liverary home folder.",
    ),
  days: msg("Days"),
  "Any local files": msg("Any local files"),
  "Uncommitted changes": msg("Uncommitted changes"),
  "Edited tracked files": msg("Edited tracked files"),
  "Rotated logs": msg("Rotated logs"),
  "Browser artifacts": msg("Browser artifacts"),
  Machine: msg("Machine"),
  Folder: msg("Folder"),
  Thread: msg("Thread"),
  "Could not load the last run.": msg("Could not load the last run."),
  "Loading last run…": msg("Loading last run…"),
  "Cleanup hasn't run yet.": msg("Cleanup hasn't run yet."),
  Cleanup: msg("Cleanup"),
  "Turn on a cleanup rule to use this.": msg("Turn on a cleanup rule to use this."),
  "Deleting…": msg("Deleting…"),
  "Last run": msg("Last run"),
  "Update the selected environments to use storage cleanup, or choose a machine that supports it.":
    msg(
      "Update the selected environments to use storage cleanup, or choose a machine that supports it.",
    ),
  "Mixed across selected machines": msg("Mixed across selected machines"),
  "Update the selected machines to configure project worktree cleanup.": msg(
    "Update the selected machines to configure project worktree cleanup.",
  ),
  "Keep this project's worktrees until you delete them manually.": msg(
    "Keep this project's worktrees until you delete them manually.",
  ),
  "Use these rules for this project.": msg("Use these rules for this project."),
  "Use each machine's worktree cleanup settings.": msg(
    "Use each machine's worktree cleanup settings.",
  ),
  "Delete worktrees with deleted threads": msg("Delete worktrees with deleted threads"),
  "Remove unused worktrees when active or archived threads are deleted. Worktrees with local changes are kept.":
    msg(
      "Remove unused worktrees when active or archived threads are deleted. Worktrees with local changes are kept.",
    ),
  "Delete merged worktrees": msg("Delete merged worktrees"),
  "Remove worktrees whose pull request is merged and whose commits are included in the default branch.":
    msg(
      "Remove worktrees whose pull request is merged and whose commits are included in the default branch.",
    ),
  "Delete inactive worktrees": msg("Delete inactive worktrees"),
  "Remove worktrees after their threads have been inactive for this many days. Branches and thread history are kept.":
    msg(
      "Remove worktrees after their threads have been inactive for this many days. Branches and thread history are kept.",
    ),
  "Offline machines will not get this setting": msg("Offline machines will not get this setting"),
  "Remove worktrees this many days after their thread settles. Set 0 days to remove them at the next cleanup. Branches and thread history are kept.":
    msg(
      "Remove worktrees this many days after their thread settles. Set 0 days to remove them at the next cleanup. Branches and thread history are kept.",
    ),
  "Delete unchanged worktrees": msg("Delete unchanged worktrees"),
  "Remove worktrees with no commits beyond the default branch.": msg(
    "Remove worktrees with no commits beyond the default branch.",
  ),
  "Includes ignored files, except node_modules.": msg(
    "Includes ignored files, except node_modules.",
  ),
  "Deletes untracked and ignored files, including .env.": msg(
    "Deletes untracked and ignored files, including .env.",
  ),
  "Keeps edits and untracked files. Deletes ignored files, including .env.": msg(
    "Keeps edits and untracked files. Deletes ignored files, including .env.",
  ),
  "Delete saved browser captures after this many days. Older capture links will no longer open.":
    msg(
      "Delete saved browser captures after this many days. Older capture links will no longer open.",
    ),
  "Delete inactive rotated log files after this many days. Current logs are kept.": msg(
    "Delete inactive rotated log files after this many days. Current logs are kept.",
  ),
  "Applying settings for": msg("Applying settings for"),
  "Environment scope": msg("Environment scope"),
  "Project scope": msg("Project scope"),
  Offline: msg("Offline"),
  "No matches found.": msg("No matches found."),
  "Unavailable environment": msg("Unavailable environment"),
  "No environments": msg("No environments"),
  "All environments": msg("All environments"),
  "Search environments": msg("Search environments"),
  "Unavailable project": msg("Unavailable project"),
  "All projects": msg("All projects"),
  "Search projects": msg("Search projects"),
  Archived: msg("Archived"),
  "Open all environments": msg("Open all environments"),
  Creation: msg("Creation"),
  Branches: msg("Branches"),
  "Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.": msg(
    {
      context: "settingsCopy.ts",
    },
  )`Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.`,
  "Start new worktrees from remote by default": msg("Start new worktrees from remote by default"),
  "Static prefix": msg("Static prefix"),
  "Semantic prefix": msg("Semantic prefix"),
  "Choose how new worktree branches are named from your first message.": msg(
    "Choose how new worktree branches are named from your first message.",
  ),
  "The model chooses a prefix that describes the work, such as feat/add-search, fix/login-timeout, or refactor/auth.":
    msg(
      "The model chooses a prefix that describes the work, such as feat/add-search, fix/login-timeout, or refactor/auth.",
    ),
  "Branch prefix": msg("Branch prefix"),
  "No prefix": msg("No prefix"),
  "Branch naming instructions": msg("Branch naming instructions"),
  "Appended to the naming prompt. The model returns the complete branch name; no prefix or suffix is added.":
    msg(
      "Appended to the naming prompt. The model returns the complete branch name; no prefix or suffix is added.",
    ),
  "Mixed. Enter instructions to apply to all selected targets.": msg(
    "Mixed. Enter instructions to apply to all selected targets.",
  ),
  "Use julius/ followed by the issue ID and a short description.": msg(
    "Use julius/ followed by the issue ID and a short description.",
  ),
  Recursive: msg({ context: "settingsCopy.ts" })`Recursive`,
  "Top level only": msg("Top level only"),
  Skip: msg("Skip"),
  "Automatic worktree cleanup": msg("Automatic worktree cleanup"),
  "Delete settled worktrees": msg("Delete settled worktrees"),
  "Delete old browser artifacts": msg("Delete old browser artifacts"),
  "Delete old rotated logs": msg("Delete old rotated logs"),
  "Custom search URL": msg("Custom search URL"),
  "Native sessions": msg("Native sessions"),
  "Early Access": msg("Early Access"),
  "Access token": msg("Access token"),
  "API token": msg("API token"),
  Token: msg("Token"),
  "API key": msg("API key"),
  Optional: msg("Optional"),
  "When you return": msg("When you return"),
  "Before the cache expires (beta)": msg("Before the cache expires (beta)"),
  "CLAUDE_CONFIG_DIR path": msg("CLAUDE_CONFIG_DIR path"),
  "The default account uses the Claude Code config directory. New additional accounts get a folder in Liverary's server data directory.":
    msg(
      "The default account uses the Claude Code config directory. New additional accounts get a folder in Liverary's server data directory.",
    ),
  "e.g. --chrome": msg("e.g. --chrome"),
  "Auto-compact after": msg("Auto-compact after"),
  "Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default.": msg(
    "Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default.",
  ),
  "e.g. 300000": msg("e.g. 300000"),
  "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.":
    msg(
      "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
    ),
  "Use default": msg("Use default"),
  "Google account": msg("Google account"),
  "Gemini API key": msg("Gemini API key"),
  "Google accounts use your subscription; API keys and Agent Platform bill usage.": msg(
    "Google accounts use your subscription; API keys and Agent Platform bill usage.",
  ),
  "Gemini or Vertex AI express key. Stored separately on the host.": msg(
    "Gemini or Vertex AI express key. Stored separately on the host.",
  ),
  "GCP project": msg("GCP project"),
  "Required for Gemini Enterprise. Agent Platform uses it when no API key is set.": msg(
    "Required for Gemini Enterprise. Agent Platform uses it when no API key is set.",
  ),
  "GCP location": msg("GCP location"),
  "Region for Gemini Enterprise or Agent Platform.": msg(
    "Region for Gemini Enterprise or Agent Platform.",
  ),
  "Custom ACP executable. Leave empty to select automatically.": msg(
    "Custom ACP executable. Leave empty to select automatically.",
  ),
  "Server URL": msg("Server URL"),
  "Stored separately on the host.": msg("Stored separately on the host."),
  "For example, liverary or liverary/ produces liverary/add-search. Leave empty for no prefix.":
    msg(
      "For example, liverary or liverary/ produces liverary/add-search. Leave empty for no prefix.",
    ),
  Executable: msg("Executable"),
  "Standalone CLI": msg("Standalone CLI"),
  "Terminal search path (PATH)": msg("Terminal search path (PATH)"),
  "Show install command": msg("Show install command"),
  "Run this command in the environment's terminal. Enter the installed CLI's full path or restart Liverary in that environment to select it from the list.":
    msg(
      "Run this command in the environment's terminal. Enter the installed CLI's full path or restart Liverary in that environment to select it from the list.",
    ),
  "The default account uses the Codex CLI home. New additional accounts get a folder in Liverary's server data directory.":
    msg(
      "The default account uses the Codex CLI home. New additional accounts get a folder in Liverary's server data directory.",
    ),
  "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.": msg(
    "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
  ),
  "Launch arguments": msg("Launch arguments"),
  "Additional CLI arguments passed to codex app-server on session start.": msg(
    "Additional CLI arguments passed to codex app-server on session start.",
  ),
  "Additional CLI arguments passed on session start.": msg(
    "Additional CLI arguments passed on session start.",
  ),
  "MCP URL copied": msg("MCP URL copied"),
  "Could not copy MCP URL": msg("Could not copy MCP URL"),
  "Management key": msg("Management key"),
  "Create link": msg("Create link"),
  "An error occurred.": msg("An error occurred."),
  "Model for source control text and branch or bookmark names. When disabled, use the text generation model configured for this environment.":
    msg(
      "Model for source control text and branch or bookmark names. When disabled, use the text generation model configured for this environment.",
    ),
  "Add a Guide tab to pull requests. An agent explains the changes and points out decisions that need review.":
    msg(
      "Add a Guide tab to pull requests. An agent explains the changes and points out decisions that need review.",
    ),
  "Signed in, but the token saved below is used while it can be read.": msg(
    "Signed in, but the token saved below is used while it can be read.",
  ),
  "That time does not exist in your time zone.": msg("That time does not exist in your time zone."),
  "Pick a date and time.": msg("Pick a date and time."),
  "Pick a time.": msg("Pick a time."),
  "Invalid run time": msg("Invalid run time"),
  "Run on": msg({ context: "settingsCopy.ts" })`Run on`,
  "Coalescing runs the latest payload once when the window from the first delivery closes. Empty keys run normally.":
    msg(
      "Coalescing runs the latest payload once when the window from the first delivery closes. Empty keys run normally.",
    ),
  "Requests with the same key run only once within 7 days.": msg(
    "Requests with the same key run only once within 7 days.",
  ),
  "Duplicate request key": msg("Duplicate request key"),
  "On webhook": msg("On webhook"),
  Once: msg("Once"),
  "Run a prompt automatically on an interval, at a fixed time, once at a set date, or when a webhook arrives.":
    msg(
      "Run a prompt automatically on an interval, at a fixed time, once at a set date, or when a webhook arrives.",
    ),
  "This environment runs an older Liverary. Update it to schedule a one-time task, or pick another schedule.":
    msg(
      "This environment runs an older Liverary. Update it to schedule a one-time task, or pick another schedule.",
    ),
  "Once is not available here": msg("Once is not available here"),
  "This task was deleted or belongs to a different project. Check your project filter.": msg(
    "This task was deleted or belongs to a different project. Check your project filter.",
  ),
  "Expo access token": msg("Expo access token"),
  "Give the host a label and limits within the ranges shown.": msg(
    "Give the host a label and limits within the ranges shown.",
  ),
  "Idle minutes must be smaller than session minutes.": msg(
    "Idle minutes must be smaller than session minutes.",
  ),
  "Enter a valid secret reference.": msg("Enter a valid secret reference."),
  "provider health interval": msg("provider health interval"),
  "Grouping rule decides how each checkout joins project groups in the sidebar. Changing it can move a checkout to a different project.":
    msg(
      "Grouping rule decides how each checkout joins project groups in the sidebar. Changing it can move a checkout to a different project.",
    ),
  "Use global default": msg("Use global default"),
  "Could not save grouping rule": msg("Could not save grouping rule"),
  "Get help": msg({ context: "settingsCopy.ts" })`Get help`,
  Organization: msg("Organization"),
  "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.":
    msg(
      "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.",
    ),
  "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.":
    msg(
      "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
    ),
  "Open pull requests and changes panels proactively": msg(
    "Open pull requests and changes panels proactively",
  ),
  "Checking credentials and loading models…": msg("Checking credentials and loading models…"),
  "Connecting…": msg("Connecting…"),
  "Automatic (mixed)": msg("Automatic (mixed)"),
  "Only built-in themes show artwork.": msg("Only built-in themes show artwork."),
  "Only built-in themes show artwork, so this theme shows the version pill.": msg(
    "Only built-in themes show artwork, so this theme shows the version pill.",
  ),
  "12-hour": msg("12-hour"),
  "24-hour": msg("24-hour"),
  "API keys, base URLs, and other per-instance CLI settings.": msg(
    "API keys, base URLs, and other per-instance CLI settings.",
  ),
  About: msg("About"),
  "Accent color": msg("Accent color"),
  "Accent color hue": msg("Accent color hue"),
  Account: msg("Account"),
  Actions: msg("Actions"),
  Add: msg("Add"),
  "Add argument": msg("Add argument"),
  "Add choice": msg("Add choice"),
  "Add color": msg("Add color"),
  "Add custom model": msg("Add custom model"),
  "Add instance": msg("Add instance"),
  "Add keybinding": msg("Add keybinding"),
  "Add project base directory": msg("Add project base directory"),
  "Add project starts in": msg("Add project starts in"),
  "Add provider": msg("Add provider"),
  "Add secret provider": msg("Add secret provider"),
  "Add theme": msg("Add theme"),
  "Add to favorites": msg("Add to favorites"),
  "Add variable": msg("Add variable"),
  "Adjust the contrast of colors and borders across the interface.": msg(
    "Adjust the contrast of colors and borders across the interface.",
  ),
  Advanced: msg({ context: "settingsCopy.ts" })`Advanced`,
  "Agent browser access": msg("Agent browser access"),
  Agents: msg("Agents"),
  "Agents can use devices": msg("Agents can use devices"),
  All: msg("All"),
  "All selected connected environments must support restart continuation.": msg(
    "All selected connected environments must support restart continuation.",
  ),
  "Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.":
    msg(
      "Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.",
    ),
  "Also include skills in the / command menu. Skills always appear when you type $.": msg(
    "Also include skills in the / command menu. Skills always appear when you type $.",
  ),
  Always: msg("Always"),
  "Antigravity download": msg("Antigravity download"),
  "Antigravity setup": msg("Antigravity setup"),
  "Any new activity un-settles a thread automatically.": msg(
    "Any new activity un-settles a thread automatically.",
  ),
  App: msg("App"),
  Appearance: msg("Appearance"),
  "Appearance mode": msg("Appearance mode"),
  Archive: msg("Archive"),
  "Archive confirmation": msg("Archive confirmation"),
  "Archived threads": msg("Archived threads"),
  Arguments: msg("Arguments"),
  "Artifacts and logs": msg("Artifacts and logs"),
  Artwork: msg("Artwork"),
  "Ask before deleting a thread and its chat history.": msg(
    "Ask before deleting a thread and its chat history.",
  ),
  "Ask before unpinning a thread from the pinned section.": msg(
    "Ask before unpinning a thread from the pinned section.",
  ),
  Authenticated: msg("Authenticated"),
  "Authentication request expired": msg("Authentication request expired"),
  "Auto-settle": msg("Auto-settle"),
  "Auto-settle inactive threads": msg("Auto-settle inactive threads"),
  "Auto-settle merged threads": msg("Auto-settle merged threads"),
  "Auto-show floating preview": msg("Auto-show floating preview"),
  Automatic: msg("Automatic"),
  "Automatic installation unavailable. Set a binary path or use another environment.": msg(
    "Automatic installation unavailable. Set a binary path or use another environment.",
  ),
  "Automatic updates are not available in this build.": msg(
    "Automatic updates are not available in this build.",
  ),
  "Automatically pull": msg("Automatically pull"),
  "Automatically resume interrupted threads after an update, crash, or machine restart on the selected environments.":
    msg(
      "Automatically resume interrupted threads after an update, crash, or machine restart on the selected environments.",
    ),
  Available: msg("Available"),
  Back: msg("Back"),
  "Background activity": msg("Background activity"),
  "Background policy details": msg("Background policy details"),
  Balanced: msg("Balanced"),
  Bars: msg("Bars"),
  "Battery saver": msg("Battery saver"),
  "Binary path": msg("Binary path"),
  "Blue & orange": msg("Blue & orange"),
  "Boring sidebar (group by project)": msg("Boring sidebar (group by project)"),
  Browser: msg("Browser"),
  "Browser profiles": msg("Browser profiles"),
  "Browser recording frame rate": msg("Browser recording frame rate"),
  "Built-in default": msg("Built-in default"),
  "CLI not detected on PATH.": msg("CLI not detected on PATH."),
  "CODEX_HOME path": msg("CODEX_HOME path"),
  Cancel: msg("Cancel"),
  "Cancel installation": msg("Cancel installation"),
  "Cancel new keybinding": msg("Cancel new keybinding"),
  "Cancel sign-in": msg("Cancel sign-in"),
  "Cancelling installation": msg("Cancelling installation"),
  "Capture animations": msg("Capture animations"),
  "Capture flash": msg("Capture flash"),
  "Capture shortcut": msg("Capture shortcut"),
  "Capture sound": msg("Capture sound"),
  "Change accent color": msg("Change accent color"),
  "Change account": msg("Change account"),
  Chat: msg("Chat"),
  "Chat width": msg("Chat width"),
  "Check installed provider CLIs for newer available versions and fetch model catalog updates. When off, new models may not appear.":
    msg(
      "Check installed provider CLIs for newer available versions and fetch model catalog updates. When off, new models may not appear.",
    ),
  "Check provider versions": msg("Check provider versions"),
  Checked: msg("Checked"),
  "Checked unavailable": msg("Checked unavailable"),
  "Checking provider status": msg("Checking provider status"),
  "Checking the Antigravity runtime.": msg("Checking the Antigravity runtime."),
  "Checking the downloaded runtime.": msg("Checking the downloaded runtime."),
  "Checking what this session is allowed to change.": msg(
    "Checking what this session is allowed to change.",
  ),
  "Checking your account…": msg("Checking your account…"),
  "Checking...": msg("Checking..."),
  "Checking…": msg("Checking…"),
  "Choice label": msg("Choice label"),
  "Choice value": msg("Choice value"),
  Choices: msg("Choices"),
  "Choose colors for additions and deletions, including change counts.": msg(
    "Choose colors for additions and deletions, including change counts.",
  ),
  "Choose how development environments are identified.": msg(
    "Choose how development environments are identified.",
  ),
  "Choose when Enter sends a prompt or inserts a new line": msg(
    "Choose when Enter sends a prompt or inserts a new line",
  ),
  "Clear color": msg("Clear color"),
  "Clear settings search": msg("Clear settings search"),
  "Click to hide email": msg("Click to hide email"),
  "Click to reveal email": msg("Click to reveal email"),
  Code: msg("Code"),
  "Code and terminal need a fixed-width font, so the current font was kept.": msg(
    "Code and terminal need a fixed-width font, so the current font was kept.",
  ),
  "Code blocks, diffs, and file previews.": msg("Code blocks, diffs, and file previews."),
  "Code blocks, diffs, file previews, and the terminal.": msg(
    "Code blocks, diffs, file previews, and the terminal.",
  ),
  "Code font": msg("Code font"),
  "Code font size": msg("Code font size"),
  Collapsed: msg("Collapsed"),
  "Color scheme": msg("Color scheme"),
  "Colors & themes": msg("Colors & themes"),
  "Combine matching repositories across environments.": msg(
    "Combine matching repositories across environments.",
  ),
  Comfortable: msg("Comfortable"),
  "Comfortable (default)": msg("Comfortable (default)"),
  Command: msg("Command"),
  "Compact idle threads": msg("Compact idle threads"),
  "Complete sign-in in the terminal below.": msg("Complete sign-in in the terminal below."),
  Composer: msg("Composer"),
  "Composer context": msg("Composer context"),
  Condition: msg("Condition"),
  "Configure manually": msg("Configure manually"),
  "Confirm thread archiving": msg("Confirm thread archiving"),
  "Confirm thread deletion": msg("Confirm thread deletion"),
  "Confirm thread unpinning": msg("Confirm thread unpinning"),
  Confirmations: msg("Confirmations"),
  Connect: msg("Connect"),
  "Connect an environment to change keybindings.": msg(
    "Connect an environment to change keybindings.",
  ),
  "Connect an environment to choose its text generation model.": msg(
    "Connect an environment to choose its text generation model.",
  ),
  "Connect an execution environment before configuring providers.": msg(
    "Connect an execution environment before configuring providers.",
  ),
  Connections: msg("Connections"),
  "Context window indicator": msg("Context window indicator"),
  "Context window indicator (legacy)": msg("Context window indicator (legacy)"),
  Continue: msg("Continue"),
  "Continue authentication": msg("Continue authentication"),
  "Continue threads after restarts": msg("Continue threads after restarts"),
  "Continue to sign-in": msg("Continue to sign-in"),
  Contrast: msg("Contrast"),
  "Conventional Commits": "Conventional Commits",
  "Copy command": msg({ context: "settingsCopy.ts" })`Copy command`,
  "Copy from…": msg("Copy from…"),
  "Copy options from a built-in model": msg("Copy options from a built-in model"),
  "Copy sign-in link": msg("Copy sign-in link"),
  "Copy update command": msg("Copy update command"),
  "Copy version": msg("Copy version"),
  "Could not add provider instance": msg("Could not add provider instance"),
  "Could not check for updates": msg("Could not check for updates"),
  "Could not confirm update": msg("Could not confirm update"),
  "Could not connect to this device": msg("Could not connect to this device"),
  "Could not continue authentication": msg("Could not continue authentication"),
  "Could not copy the sign-in link.": msg("Could not copy the sign-in link."),
  "Could not copy version": msg("Could not copy version"),
  "Could not delete provider instance": msg("Could not delete provider instance"),
  "Could not finish sign-in on this computer. Try again or paste the redirect URL below.": msg(
    "Could not finish sign-in on this computer. Try again or paste the redirect URL below.",
  ),
  "Could not open the sign-in page. Copy the link and open it in your browser.": msg(
    "Could not open the sign-in page. Copy the link and open it in your browser.",
  ),
  "Could not read setup status. Reconnect and try again.": msg(
    "Could not read setup status. Reconnect and try again.",
  ),
  "Could not reset provider instance": msg("Could not reset provider instance"),
  "Could not send input to the provider sign-in terminal.": msg(
    "Could not send input to the provider sign-in terminal.",
  ),
  "Could not update provider instance": msg("Could not update provider instance"),
  "Couldn't change this setting.": msg("Couldn't change this setting."),
  "Couldn’t remove theme": msg("Couldn’t remove theme"),
  "Couldn’t restore theme settings": msg("Couldn’t restore theme settings"),
  "Couldn’t save theme selection": msg("Couldn’t save theme selection"),
  "Create theme": msg("Create theme"),
  "Created at": msg("Created at"),
  "Custom hex accent color": msg("Custom hex accent color"),
  "Custom instructions": msg("Custom instructions"),
  "Custom models are always shown in the picker": msg(
    "Custom models are always shown in the picker",
  ),
  "Custom option": msg("Custom option"),
  "Custom…": msg("Custom…"),
  Dark: msg({ context: "settingsCopy.ts" })`Dark`,
  "Days of inactivity before auto-settle": msg("Days of inactivity before auto-settle"),
  Default: msg("Default"),
  "Default automatic pull": msg("Default automatic pull"),
  "Default browser appearance": msg("Default browser appearance"),
  "Default browser profile": msg("Default browser profile"),
  "Default browser viewport": msg("Default browser viewport"),
  "Default browser zoom": msg("Default browser zoom"),
  "Default choice": msg("Default choice"),
  "Default diff file state": msg("Default diff file state"),
  "Default merge method": msg("Default merge method"),
  "Default model": msg("Default model"),
  "Default model for new threads, selected automatically. Projects can override it.": msg(
    "Default model for new threads, selected automatically. Projects can override it.",
  ),
  "Default model for new threads. Projects can override it.": msg(
    "Default model for new threads. Projects can override it.",
  ),
  "Default model not saved": msg("Default model not saved"),
  "Default permissions": msg("Default permissions"),
  "Default permissions for new threads. Projects can override them.": msg(
    "Default permissions for new threads. Projects can override them.",
  ),
  "Default pull request merge method": msg("Default pull request merge method"),
  "Default workspace": msg("Default workspace"),
  "Delete confirmation": msg("Delete confirmation"),
  "Delete now": msg("Delete now"),
  "Dev artwork": msg("Dev artwork"),
  Device: msg("Device"),
  "Device sources": msg("Device sources"),
  "Device that runs this provider.": msg("Device that runs this provider."),
  "Device unavailable": msg("Device unavailable"),
  Devices: msg("Devices"),
  Diagnostics: msg("Diagnostics"),
  "Diff colors": msg("Diff colors"),
  "Diff layout": msg({ context: "settingsCopy.ts" })`Diff layout`,
  "Diff whitespace changes": msg("Diff whitespace changes"),
  Diffs: msg("Diffs"),
  "Diffs & pull requests": msg("Diffs & pull requests"),
  Direct: msg({ context: "settingsCopy.ts" })`Direct`,
  "Disable all": msg("Disable all"),
  Disabled: msg({ context: "settingsCopy.ts" })`Disabled`,
  "Discovering sign-in methods…": msg("Discovering sign-in methods…"),
  Display: msg("Display"),
  "Display name": msg("Display name"),
  Docs: msg("Docs"),
  Done: msg("Done"),
  "Double press": msg("Double press"),
  Download: msg("Download"),
  "Download failed.": msg("Download failed."),
  "Downloading…": msg("Downloading…"),
  Driver: msg("Driver"),
  "Duplicate theme": msg("Duplicate theme"),
  "Each paragraph or code block appears as soon as it is complete.": msg(
    "Each paragraph or code block appears as soon as it is complete.",
  ),
  "Edit name and options": msg("Edit name and options"),
  "Edit theme": msg("Edit theme"),
  "Effort display": msg("Effort display"),
  Empty: msg("Empty"),
  "Enable Antigravity": msg("Enable Antigravity"),
  "Enable all": msg("Enable all"),
  "Enter a model slug.": msg("Enter a model slug."),
  "Enter manually": msg("Enter manually"),
  "Enter your credentials below.": msg("Enter your credentials below."),
  Environment: msg("Environment"),
  "Environment icon": msg("Environment icon"),
  "Environment identification": msg("Environment identification"),
  "Environment-wide setting. Select an environment to change it.": msg(
    "Environment-wide setting. Select an environment to change it.",
  ),
  Environments: msg("Environments"),
  "Everything outside code blocks and the terminal.": msg(
    "Everything outside code blocks and the terminal.",
  ),
  "Executable is required.": msg("Executable is required."),
  "Executable name or path on this environment.": msg(
    "Executable name or path on this environment.",
  ),
  Expanded: msg({ context: "settingsCopy.ts" })`Expanded`,
  "Export theme file": msg("Export theme file"),
  "Extracting Antigravity.": msg("Extracting Antigravity."),
  "Failed to refresh providers": msg("Failed to refresh providers"),
  "Fallback model": msg("Fallback model"),
  "Fallback model not saved": msg("Fallback model not saved"),
  "Fast mode": msg("Fast mode"),
  "Filter models": msg("Filter models"),
  "Finish signing in in your browser.": msg("Finish signing in in your browser."),
  "Fix the expression above to continue editing visually.": msg(
    "Fix the expression above to continue editing visually.",
  ),
  "Fold working and monitoring threads into a Working section. They return to the top of the inbox when they need you. The boring sidebar in Labs has no Working section.":
    msg(
      "Fold working and monitoring threads into a Working section. They return to the top of the inbox when they need you. The boring sidebar in Labs has no Working section.",
    ),
  "Follow change request templates": msg("Follow change request templates"),
  "Follow system": msg("Follow system"),
  "Follow the system appearance": msg("Follow the system appearance"),
  "Follow-up behavior": msg("Follow-up behavior"),
  "Follow-ups": msg("Follow-ups"),
  "Font smoothing": msg("Font smoothing"),
  Full: msg("Full"),
  General: msg("General"),
  "Git fetch interval": msg("Git fetch interval"),
  "Glass opacity": msg("Glass opacity"),
  Group: msg("Group"),
  "Guest links": msg("Guest links"),
  "Stop all active guest links in the selected environments.": msg(
    "Stop all active guest links in the selected environments.",
  ),

  "Health check interval": msg("Health check interval"),
  "Hidden from picker": msg("Hidden from picker"),
  "Hide whitespace changes": msg("Hide whitespace changes"),
  "Hide whitespace changes by default": msg("Hide whitespace changes by default"),
  "Higher values make menus, dialogs, and the composer more solid.": msg(
    "Higher values make menus, dialogs, and the composer more solid.",
  ),
  Hold: msg("Hold"),
  "Hold mode also quits on two quick presses.": msg("Hold mode also quits on two quick presses."),
  "How new worktrees in this project populate git submodules.": msg(
    "How new worktrees in this project populate git submodules.",
  ),
  "How new worktrees populate git submodules. Projects and their liverary.json can override it.":
    msg(
      "How new worktrees populate git submodules. Projects and their liverary.json can override it.",
    ),

  "If sign-in doesn't return to Liverary, paste the URL from the final localhost page.": msg(
    "If sign-in doesn't return to Liverary, paste the URL from the final localhost page.",
  ),
  "If the final localhost page does not load, paste its full URL here.": msg(
    "If the final localhost page does not load, paste its full URL here.",
  ),
  "In-app notifications": msg("In-app notifications"),
  "Inactivity does not settle threads with a pull request. Merge and close still do.": msg(
    "Inactivity does not settle threads with a pull request. Merge and close still do.",
  ),
  "Include app text": msg("Include app text"),
  Incompatible: msg("Incompatible"),
  Inherit: msg("Inherit"),
  "Inherited from the project's configuration file": msg(
    "Inherited from the project's configuration file",
  ),
  Inherits: msg("Inherits"),
  "Inspect processes, resource use, and logs on one environment at a time.": msg(
    "Inspect processes, resource use, and logs on one environment at a time.",
  ),
  "Inspect processes, resource use, and logs on this environment.": msg(
    "Inspect processes, resource use, and logs on this environment.",
  ),
  Install: msg("Install"),
  "Install Antigravity": msg("Install Antigravity"),
  "Install and manage Antigravity.": msg("Install and manage Antigravity."),
  "Install failed.": msg("Install failed."),
  "Install managed runtime": msg("Install managed runtime"),
  "Installed · Sign-in not checked": msg("Installed · Sign-in not checked"),
  "Instance ID": msg("Instance ID"),
  "Instance ID is required.": msg("Instance ID is required."),
  "Instance ID must be 64 characters or fewer.": msg("Instance ID must be 64 characters or fewer."),
  "Instance ID must start with a letter and use only letters, digits, '-', or '_'.": msg(
    "Instance ID must start with a letter and use only letters, digits, '-', or '_'.",
  ),
  "Instance label": msg("Instance label"),
  Interface: msg("Interface"),
  "Interface font": msg("Interface font"),
  "Interface font size": msg("Interface font size"),
  "It’s now active.": msg("It’s now active."),
  "Keep agent credits": msg("Keep agent credits"),
  "Keep branch and worktree controls below the composer after a thread starts.": msg(
    "Keep branch and worktree controls below the composer after a thread starts.",
  ),
  "Keep composer context visible in active threads": msg(
    "Keep composer context visible in active threads",
  ),
  "Keep threads with a PR": msg("Keep threads with a PR"),
  "Keep worktrees with local changes": msg("Keep worktrees with local changes"),
  "Keeps the default branch current when the checkout has no local changes or commits. Projects can override it.":
    msg(
      "Keeps the default branch current when the checkout has no local changes or commits. Projects can override it.",
    ),
  "Keeps this project's default branch current when the checkout has no local changes or commits.":
    msg(
      "Keeps this project's default branch current when the checkout has no local changes or commits.",
    ),
  Keybindings: msg("Keybindings"),
  "Known broken version": msg("Known broken version"),
  Label: msg("Label"),
  Labs: msg("Labs"),
  "Last selected": msg("Last selected"),
  "Last user message": msg("Last user message"),
  'Leave empty to use "~/" when the Add Project browser opens.': msg(
    'Leave empty to use "~/" when the Add Project browser opens.',
  ),
  Legal: msg("Legal"),
  "Letters, digits, '-', or '_'.": msg("Letters, digits, '-', or '_'."),
  Light: msg({ context: "settingsCopy.ts" })`Light`,
  "Light and dark theme variants": msg("Light and dark theme variants"),
  "Limited permissions": msg("Limited permissions"),
  "Limited support": msg("Limited support"),
  "Linked environments": msg("Linked environments"),
  "Load balancing": msg("Load balancing"),
  "Loading devices": msg("Loading devices"),
  "Loading provider settings": msg("Loading provider settings"),
  "Loading sign-in terminal…": msg("Loading sign-in terminal…"),
  "Local device": msg("Local device"),
  "Local environment": msg("Local environment"),
  "Local simulators": msg("Local simulators"),
  Maintenance: msg("Maintenance"),
  "Managed binary cleanup failed.": msg("Managed binary cleanup failed."),
  Manual: msg("Manual"),
  Mixed: msg("Mixed"),
  "Mixed across selected environments": msg("Mixed across selected environments"),
  Model: msg("Model"),
  "Model for new threads in this project.": msg("Model for new threads in this project."),
  "Model preferences and custom models are saved on the selected environment and shared across connected devices.":
    msg(
      "Model preferences and custom models are saved on the selected environment and shared across connected devices.",
    ),
  Models: msg("Models"),
  "Monospace font": msg("Monospace font"),
  "More providers": msg("More providers"),
  "Move down": msg("Move down"),
  "Move up": msg("Move up"),
  "Needs attention": msg("Needs attention"),
  "Negate group": msg("Negate group"),
  "Network access": msg("Network access"),
  Never: msg("Never"),
  "New keybinding": msg("New keybinding"),
  "New projects": msg("New projects"),
  "New thread mode": msg("New thread mode"),
  "New threads": msg("New threads"),
  "New worktrees start from remote": msg("New worktrees start from remote"),
  Next: msg("Next"),
  "No connected devices": msg("No connected devices"),
  "No custom options. The composer uses the provider's default options.": msg(
    "No custom options. The composer uses the provider's default options.",
  ),
  "No fonts found.": msg("No fonts found."),
  "No in-app sign-in advertised. Follow the provider's docs to finish setup.": msg(
    "No in-app sign-in advertised. Follow the provider's docs to finish setup.",
  ),
  "No keybindings match your search.": msg("No keybindings match your search."),
  "No models match.": msg("No models match."),
  "No models reported for this provider yet.": msg("No models reported for this provider yet."),
  "No providers available": msg("No providers available"),
  "No providers configured.": msg("No providers configured."),
  "No reasoning": msg("No reasoning"),
  "No settings found": msg("No settings found"),
  "No text generation providers available.": msg("No text generation providers available."),
  None: msg("None"),
  Not: msg("Not"),
  "Not authenticated": msg("Not authenticated"),
  "Not found": msg("Not found"),
  "Not installed": msg("Not installed"),
  "Not installed.": msg("Not installed."),
  "Not set": msg("Not set"),
  "Notices for dependencies, assets, and optional tools used by Liverary.": msg(
    "Notices for dependencies, assets, and optional tools used by Liverary.",
  ),
  Notifications: msg("Notifications"),
  "Notifications are unavailable in this browser. Sound only is still available.": msg(
    "Notifications are unavailable in this browser. Sound only is still available.",
  ),
  "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.":
    msg(
      "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.",
    ),
  Off: msg("Off"),
  On: msg("On"),
  "One literal argument per row, in launch order.": msg(
    "One literal argument per row, in launch order.",
  ),
  "Only the box you write prompts in. Mono works well here.": msg(
    "Only the box you write prompts in. Mono works well here.",
  ),
  "Open browser": msg("Open browser"),
  "Open docs": msg("Open docs"),
  "Open keybindings.json": msg("Open keybindings.json"),
  "Open linked pull requests first. Otherwise, open Changes for edits to at least 3 files or 50 lines.":
    msg(
      "Open linked pull requests first. Otherwise, open Changes for edits to at least 3 files or 50 lines.",
    ),
  "Open links in": msg("Open links in"),
  "Open source licenses": msg("Open source licenses"),
  "OpenTelemetry export": msg("OpenTelemetry export"),
  Option: msg("Option"),
  "Option id": msg("Option id"),
  "Option label": msg("Option label"),
  "Option type": msg("Option type"),
  "Optional marker shown in the picker.": msg("Optional marker shown in the picker."),
  "Options shown in the composer": msg("Options shown in the composer"),
  "Order of projects in the sidebar project picker and command palette.": msg(
    "Order of projects in the sidebar project picker and command palette.",
  ),
  "Overridden by": msg("Overridden by"),
  "Overridden for this project": msg("Overridden for this project"),
  "Overridden for this project. Show where this value comes from": msg(
    "Overridden for this project. Show where this value comes from",
  ),
  "Panel animation duration": msg("Panel animation duration"),
  "Panel animations": msg("Panel animations"),
  "Paste the URL from the sign-in tab": msg("Paste the URL from the sign-in tab"),
  Performance: msg("Performance"),
  Permissions: msg("Permissions"),
  "Permissions for new threads in this project.": msg(
    "Permissions for new threads in this project.",
  ),
  "Plain text": msg("Plain text"),
  "Press shortcut": msg("Press shortcut"),
  "Primary device": msg("Primary device"),
  "Privacy policy": msg("Privacy policy"),
  Project: msg("Project"),
  "Project Grouping": msg("Project Grouping"),
  "Project defaults and overrides": msg("Project defaults and overrides"),
  "Project grouping": msg("Project grouping"),
  "Project order": msg("Project order"),
  "Project overview": msg("Project overview"),
  Projects: msg("Projects"),
  "Prompt font": msg("Prompt font"),
  "Prompt font size": msg("Prompt font size"),
  Provider: msg({ context: "settingsCopy.ts" })`Provider`,
  "Provider default": msg("Provider default"),
  "Provider deleted, but managed files remain": msg("Provider deleted, but managed files remain"),
  "Provider health check interval in seconds": msg("Provider health check interval in seconds"),
  "Provider instance added": msg("Provider instance added"),
  "Provider settings are unavailable": msg("Provider settings are unavailable"),
  "Provider setup failed.": msg("Provider setup failed."),
  "Provider setup failed. Try again.": msg("Provider setup failed. Try again."),
  "Provider setup is read-only.": msg("Provider setup is read-only."),
  "Provider sign-in failed. Try again.": msg("Provider sign-in failed. Try again."),
  "Provider update checks": msg("Provider update checks"),
  Providers: msg({ context: "settingsCopy.ts" })`Providers`,
  "Publish agent activity": msg("Publish agent activity"),
  "Pull request sharing": msg("Pull request sharing"),
  "Pull requests": "PR",
  "Pull requests in this project start with this method.": msg(
    "Pull requests in this project start with this method.",
  ),
  "Pull requests start with this method. Last selected reuses whatever you chose most recently on this device.":
    msg(
      "Pull requests start with this method. Last selected reuses whatever you chose most recently on this device.",
    ),
  Queue: msg("Queue"),
  "Quit shortcut": msg("Quit shortcut"),
  "Quit shortcut behavior": msg("Quit shortcut behavior"),
  "Reading connected execution environments.": msg("Reading connected execution environments."),
  Ready: msg("Ready"),
  "Reconnect the selected environment to change this setting.": msg(
    "Reconnect the selected environment to change this setting.",
  ),
  "Reconnect this device to set up its provider, or select another device.": msg(
    "Reconnect this device to set up its provider, or select another device.",
  ),
  "Red & green (default)": msg("Red & green (default)"),
  "Refresh provider status": msg({ context: "settingsCopy.ts" })`Refresh provider status`,
  "Refresh provider status, versions, and models in the background. Set to 0 to disable.": msg(
    "Refresh provider status, versions, and models in the background. Set to 0 to disable.",
  ),
  "Refresh the provider and start the authentication flow again.": msg(
    "Refresh the provider and start the authentication flow again.",
  ),
  "Refreshing providers": msg("Refreshing providers"),
  "Reinstall Antigravity": msg("Reinstall Antigravity"),
  "Remote device": msg("Remote device"),
  Remove: msg("Remove"),
  "Remove agent credits when merging": msg("Remove agent credits when merging"),
  "Remove choice": msg("Remove choice"),
  "Remove custom model": msg("Remove custom model"),
  "Remove downloaded runtime": msg("Remove downloaded runtime"),
  "Remove from favorites": msg({ context: "settingsCopy.ts" })`Remove from favorites`,
  "Remove recognized agent credit lines from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.":
    msg(
      "Remove recognized agent credit lines from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.",
    ),
  "Remove theme": msg("Remove theme"),
  "Remove themes": msg("Remove themes"),
  "Removing runtime": msg("Removing runtime"),
  "Render math": msg("Render math"),
  "Repository conventions": msg("Repository conventions"),
  "Require a second click on the inline archive action before a thread is archived.": msg(
    "Require a second click on the inline archive action before a thread is archived.",
  ),
  Reset: msg("Reset"),
  "Reset automatic pull to off": msg("Reset automatic pull to off"),
  "Reset to default": msg("Reset to default"),
  "Reset to inherited value": msg("Reset to inherited value"),
  "Reset to last selected": msg("Reset to last selected"),
  "Reset to the device setting": msg("Reset to the device setting"),
  "Response streaming": msg("Response streaming"),
  "Restart and turn off": msg("Restart and turn off"),
  "Restart and turn on": msg("Restart and turn on"),
  "Restarting…": msg("Restarting…"),
  "Restore default settings?": msg("Restore default settings?"),
  "Resume after usage limits": msg("Resume after usage limits"),
  "Resume usage-limit stops at the reported reset time. Each thread can cancel its scheduled continuation.":
    msg(
      "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
    ),
  "Retry connection": msg("Retry connection"),
  "Retry installation": msg("Retry installation"),
  "Retry setup status": msg("Retry setup status"),
  "Retry sign-in": msg("Retry sign-in"),
  Review: msg("Review"),
  "Review guide instructions": msg("Review guide instructions"),
  "Review guide model": msg("Review guide model"),
  "Review guides (beta)": msg("Review guides (beta)"),
  "Rich text composer": msg("Rich text composer"),
  "Run Liverary's CLI as `liverary` from any terminal.": msg(
    "Run Liverary's CLI as `liverary` from any terminal.",
  ),
  "Run agents on this computer. Turn off to use Liverary only with remote environments.": msg(
    "Run agents on this computer. Turn off to use Liverary only with remote environments.",
  ),
  "Run it in a terminal when you are ready to update.": msg(
    "Run it in a terminal when you are ready to update.",
  ),
  Runtime: msg("Runtime"),
  "Same on all machines": msg("Same on all machines"),
  Save: msg("Save"),
  Saving: msg("Saving"),
  "Scheduled tasks": msg("Scheduled tasks"),
  Search: msg("Search"),
  "Search engine": msg("Search engine"),
  "Search fonts…": msg("Search fonts…"),
  "Search keybindings": msg("Search keybindings"),
  "Search settings": msg("Search settings"),
  "Secret providers": msg("Secret providers"),
  Secrets: msg("Secrets"),
  "Send shortcut": msg("Send shortcut"),
  "Sensitive values are stored separately and never returned to the app.": msg(
    "Sensitive values are stored separately and never returned to the app.",
  ),
  "Sensitive, stored separately": msg("Sensitive, stored separately"),
  "Separate fonts": msg("Separate fonts"),
  "Set how fast panels open and close.": msg("Set how fast panels open and close."),
  "Set how wide messages and the composer can grow on large screens.": msg(
    "Set how wide messages and the composer can grow on large screens.",
  ),
  "Set on the environment": msg("Set on the environment"),
  "Set the prompt, code, and terminal fonts separately instead of one monospace font.": msg(
    "Set the prompt, code, and terminal fonts separately instead of one monospace font.",
  ),
  "Set whether the diff panel ignores whitespace-only edits by default.": msg(
    "Set whether the diff panel ignores whitespace-only edits by default.",
  ),
  Settings: msg("Settings"),
  "Settings breadcrumb": msg("Settings breadcrumb"),
  "Settings search results": msg("Settings search results"),
  "Settings sections": msg("Settings sections"),
  "Settle a thread when its pull request merges. Closed pull requests still settle automatically.":
    msg(
      "Settle a thread when its pull request merges. Closed pull requests still settle automatically.",
    ),
  Setup: msg("Setup"),
  "Setup unavailable": msg("Setup unavailable"),
  "Shadow home path": msg("Shadow home path"),
  "Sharing & access": msg("Sharing & access"),
  "Show development artwork in the sidebar header.": msg(
    "Show development artwork in the sidebar header.",
  ),
  "Show a toast when another thread finishes, fails, or needs input or approval while this app has focus.":
    msg(
      "Show a toast when another thread finishes, fails, or needs input or approval while this app has focus.",
    ),
  "Show diffs stacked or side by side. The toggle in the diff toolbar changes this too.": msg(
    "Show diffs stacked or side by side. The toggle in the diff toolbar changes this too.",
  ),
  "Show finished paragraphs": msg("Show finished paragraphs"),
  "Show formatted Markdown as you type.": msg("Show formatted Markdown as you type."),
  "Show key presses in recordings": msg("Show key presses in recordings"),
  "Show less": msg({ context: "settingsCopy.ts" })`Show less`,
  "Show more": msg("Show more"),
  "Show mouse presses in recordings": msg("Show mouse presses in recordings"),
  "Show reasoning effort in the composer as its name, such as High, or as bars.": msg(
    "Show reasoning effort in the composer as its name, such as High, or as bars.",
  ),
  "Show skills in slash menu": msg("Show skills in slash menu"),
  "Shown in picker": msg("Shown in picker"),
  "Shown in the provider list.": msg("Shown in the provider list."),
  "Shows context window usage as a circular indicator in the composer.": msg(
    "Shows context window usage as a circular indicator in the composer.",
  ),
  Sidebar: msg({ context: "settingsCopy.ts" })`Sidebar`,
  "Sidebar threads with no activity for this long settle automatically.": msg(
    "Sidebar threads with no activity for this long settle automatically.",
  ),
  "Sign in": msg("Sign in"),
  "Sign out": msg("Sign out"),
  "Sign-in method": msg("Sign-in method"),
  "Signed in as": msg("Signed in as"),
  "Signed in.": msg("Signed in."),
  "Simlock device hosts (alpha)": msg("Simlock device hosts (alpha)"),
  "Skip for now": msg("Skip for now"),
  SnapShots: msg("SnapShots"),
  Snooze: msg({ context: "settingsCopy.ts" })`Snooze`,
  "Snooze options": msg("Snooze options"),
  "Snooze until limits reset": msg("Snooze until limits reset"),
  "Something went wrong.": msg({ context: "settingsCopy.ts" })`Something went wrong.`,
  Source: msg("Source"),
  "Source control": msg("Source control"),
  "Source control writer model": msg("Source control writer model"),
  "Source control writing style": msg("Source control writing style"),
  Split: msg("Split"),
  Stacked: msg({ context: "settingsCopy.ts" })`Stacked`,
  "Start from remote": msg("Start from remote"),
  "Start with files expanded or collapsed when opening diffs or a pull request's Code tab.": msg(
    "Start with files expanded or collapsed when opening diffs or a pull request's Code tab.",
  ),
  "Starting installation": msg("Starting installation"),
  "Starting sign-in…": msg("Starting sign-in…"),
  "Starting update": msg("Starting update"),
  Status: msg("Status"),
  Steer: msg({ context: "settingsCopy.ts" })`Steer`,
  "Stored secret, enter a new value to replace": msg("Stored secret, enter a new value to replace"),
  Submodules: msg("Submodules"),
  System: msg("System"),
  "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while Liverary is open.":
    msg(
      "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while Liverary is open.",
    ),
  "System default": msg("System default"),
  "System monospace": msg("System monospace"),
  "Liverary does not recognize this condition yet. It can still be saved, but it may not match unless the runtime provides it.":
    msg(
      "Liverary does not recognize this condition yet. It can still be saved, but it may not match unless the runtime provides it.",
    ),
  "Liverary will restart and start running a server on this computer again.": msg(
    "Liverary will restart and start running a server on this computer again.",
  ),
  "Liverary will restart without running a server on this computer. Any agents and terminals running here will stop, and other devices will no longer be able to connect to this computer. Your projects, history, and remote environments are unaffected.":
    msg(
      "Liverary will restart without running a server on this computer. Any agents and terminals running here will stop, and other devices will no longer be able to connect to this computer. Your projects, history, and remote environments are unaffected.",
    ),

  "Tailscale HTTPS": "Tailscale HTTPS",
  "Terminal font": msg("Terminal font"),
  "Terminal font size": msg("Terminal font size"),
  "Terminal output, independent from code blocks and diffs.": msg(
    "Terminal output, independent from code blocks and diffs.",
  ),
  "Text appears once the agent finishes its turn.": msg(
    "Text appears once the agent finishes its turn.",
  ),
  "Text generation": msg("Text generation"),
  "Text generation model": msg("Text generation model"),
  "Text generation model not saved": msg("Text generation model not saved"),
  "That custom model is already saved.": msg("That custom model is already saved."),
  "That model is already built in.": msg("That model is already built in."),
  "The authentication request expired.": msg("The authentication request expired."),
  "The browser may claim some shortcuts first. The desktop app receives them all.": msg(
    "The browser may claim some shortcuts first. The desktop app receives them all.",
  ),
  "The configured Antigravity runtime has not been checked.": msg(
    "The configured Antigravity runtime has not been checked.",
  ),
  "The configured Antigravity runtime is unavailable.": msg(
    "The configured Antigravity runtime is unavailable.",
  ),
  "The keybinding was not removed.": msg("The keybinding was not removed."),
  "The keybinding was not saved.": msg("The keybinding was not saved."),
  "The keybindings file was not opened.": msg("The keybindings file was not opened."),
  "The most recent matching binding wins when both conditions can apply.": msg(
    "The most recent matching binding wins when both conditions can apply.",
  ),
  "The provider failed its startup checks.": msg("The provider failed its startup checks."),
  "The provider is installed, but the server could not fully verify it.": msg(
    "The provider is installed, but the server could not fully verify it.",
  ),
  "The provider sign-in terminal is no longer available.": msg(
    "The provider sign-in terminal is no longer available.",
  ),
  "The provider update command could not be started.": msg(
    "The provider update command could not be started.",
  ),
  "The selected targets use different streaming modes.": msg(
    "The selected targets use different streaming modes.",
  ),
  "The settings update failed.": msg("The settings update failed."),
  "Theme mix": msg("Theme mix"),
  Themes: msg("Themes"),
  "This connection can view keybindings but cannot change them.": msg(
    "This connection can view keybindings but cannot change them.",
  ),
  "This driver has no required configuration. You can add the instance now.": msg(
    "This driver has no required configuration. You can add the instance now.",
  ),
  "This interval is configured here, then the shared Background activity policy decides whether provider probes may run when the timer fires. Custom intervals appear as Advanced in Maintenance settings.":
    msg(
      "This interval is configured here, then the shared Background activity policy decides whether provider probes may run when the timer fires. Custom intervals appear as Advanced in Maintenance settings.",
    ),
  "This machine": msg("This machine"),
  "This provider instance is no longer available on this device.": msg(
    "This provider instance is no longer available on this device.",
  ),
  "This provider is installed but disabled for new sessions in Liverary.": msg(
    "This provider is installed but disabled for new sessions in Liverary.",
  ),
  "Thread details": msg({ context: "settingsCopy.ts" })`Thread details`,
  "Thread notifications": msg("Thread notifications"),
  "Thread title instructions": msg("Thread title instructions"),
  Threads: msg({ context: "settingsCopy.ts" })`Threads`,
  "Time format": msg("Time format"),
  "Timestamp format": msg("Timestamp format"),
  Toggle: msg({ context: "settingsCopy.ts" })`Toggle`,
  "Toggle account email visibility": msg("Toggle account email visibility"),
  "Try again.": msg({ context: "settingsCopy.ts" })`Try again.`,
  "Turn off local environment?": msg("Turn off local environment?"),
  "Turn on local environment?": msg("Turn on local environment?"),
  "Turned off. Agents only run in remote environments.": msg(
    "Turned off. Agents only run in remote environments.",
  ),
  "Two-line folder rows": msg("Two-line folder rows"),
  "Typeset LaTeX math, such as $x^2$ or \\[x^2\\], in messages and Markdown previews. The composer keeps TeX source editable.":
    msg(
      "Typeset LaTeX math, such as $x^2$ or \\[x^2\\], in messages and Markdown previews. The composer keeps TeX source editable.",
    ),
  Typography: msg("Typography"),
  "Unable to open keybindings file": msg({
    context: "settingsCopy.ts",
  })`Unable to open keybindings file`,
  "Unable to remove keybinding": msg("Unable to remove keybinding"),
  "Unable to save keybinding": msg("Unable to save keybinding"),
  Unassigned: msg("Unassigned"),
  Unavailable: msg("Unavailable"),
  "Unpin confirmation": msg("Unpin confirmation"),
  Unsupported: msg("Unsupported"),
  "Unsupported version": msg("Unsupported version"),
  "Update Antigravity": msg("Update Antigravity"),
  "Update available": msg("Update available"),
  "Update check failed.": msg("Update check failed."),
  "Update confirmation failed.": msg("Update confirmation failed."),
  "Update for full support.": msg("Update for full support."),
  "Update now": msg("Update now"),
  "Update required": msg("Update required"),
  "Update this environment to manage Antigravity.": msg(
    "Update this environment to manage Antigravity.",
  ),
  Updates: msg("Updates"),
  "Usage limits": msg("Usage limits"),
  "Usage providers": msg("Usage providers"),
  "Use devices": msg("Use devices"),
  "Use for both light and dark": msg("Use for both light and dark"),
  "Use the first variants for light and dark": msg("Use the first variants for light and dark"),
  "Use thinner grayscale text smoothing instead of the macOS default.": msg(
    "Use thinner grayscale text smoothing instead of the macOS default.",
  ),
  "Used for new threads when the default model's provider is out of usage.": msg(
    "Used for new threads when the default model's provider is out of usage.",
  ),
  "Used for thread titles and other generated text on connected devices with this provider. Source control can override it.":
    msg(
      "Used for thread titles and other generated text on connected devices with this provider. Source control can override it.",
    ),
  "Uses the custom binary path below. Installation keeps that path.": msg(
    "Uses the custom binary path below. Installation keeps that path.",
  ),
  "Version pill": msg("Version pill"),
  "View diagnostics": msg("View diagnostics"),
  "View licenses": msg("View licenses"),
  "View policy": msg("View policy"),
  "WSL backend": msg("WSL backend"),
  "Wait for the full response": msg("Wait for the full response"),
  "Waiting for the server to report installation and authentication details.": msg(
    "Waiting for the server to report installation and authentication details.",
  ),
  When: msg("When"),
  "When expression": msg("When expression"),
  "When to compact an idle Claude thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Each Claude provider can override this.":
    msg(
      "When to compact an idle Claude thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Each Claude provider can override this.",
    ),
  "Where new threads in this project start.": msg("Where new threads in this project start."),
  "Where new threads start. Projects and their liverary.json can override it.": msg(
    "Where new threads start. Projects and their liverary.json can override it.",
  ),
  Wide: msg("Wide"),
  Word: msg("Word"),
  "Word (default)": msg("Word (default)"),
  "Word wrap": msg("Word wrap"),
  "Working section": msg("Working section"),
  Workspace: msg("Workspace"),
  "Worktree branch naming": msg("Worktree branch naming"),
  "Worktree cleanup": msg("Worktree cleanup"),
  "Worktree location": msg("Worktree location"),
  "Worktree submodules": msg("Worktree submodules"),
  Worktrees: msg("Worktrees"),
  "Wrap code, diffs, and file previews by default": msg(
    "Wrap code, diffs, and file previews by default",
  ),
  "Wrap long lines in code blocks, diffs, and file previews by default.": msg(
    "Wrap long lines in code blocks, diffs, and file previews by default.",
  ),
  "You can bring it back anytime by importing its JSON file.": msg(
    "You can bring it back anytime by importing its JSON file.",
  ),
  "add project base directory": msg("add project base directory"),
  and: msg("and"),
  "archive confirmation": msg("archive confirmation"),
  "auto-settle": msg("Auto-settle"),
  "chat width": msg("chat width"),
  "compact idle threads": msg("compact idle threads"),
  "composer context": msg("composer context"),
  "continue threads after restarts": msg("continue threads after restarts"),
  contrast: msg("Contrast"),
  custom: msg("Custom"),
  default: msg("Default"),
  "default automatic pull": msg("default automatic pull"),
  "default diff file state": msg("default diff file state"),
  "default merge method": msg("default merge method"),
  "default model": msg("default model"),
  "default permissions": msg("default permissions"),
  "default workspace": msg("default workspace"),
  "delete confirmation": msg("delete confirmation"),
  "diff colors": msg("diff colors"),
  "diff layout": msg("diff layout"),
  "diff whitespace changes": msg("diff whitespace changes"),
  "e.g. Work": msg("e.g. Work"),
  "e.g. dsh": msg("e.g. dsh"),
  "effort display": msg("effort display"),
  "environment identification": msg("environment identification"),
  "fallback model": msg("fallback model"),
  "follow-up behavior": msg("follow-up behavior"),
  "font smoothing": msg("font smoothing"),
  "glass opacity": msg("glass opacity"),
  model: msg("Model"),
  "new keybinding": msg("new keybinding"),
  or: msg("or"),
  "or, update manually using": msg("or, update manually using"),
  override: msg("override"),
  "panel animations": msg("panel animations"),
  "project grouping": msg("project grouping"),
  "project order": msg("project order"),
  "provider update checks": msg("provider update checks"),
  "quit shortcut behavior": msg("quit shortcut behavior"),
  "response streaming": msg("response streaming"),
  "rich text composer": msg("rich text composer"),
  seconds: msg("seconds"),
  "send shortcut": msg("send shortcut"),
  "liverary command": "Liverary CLI",
  "text generation model": msg("text generation model"),
  "time format": msg("time format"),
  "unpin confirmation": msg("unpin confirmation"),
  value: msg("Value"),
  "working section": msg("working section"),
  "worktree submodules": msg("worktree submodules"),
  "the primary environment": msg("the primary environment"),
  "Reset all": msg("Reset all"),
  Updating: msg("Updating"),
  "Clear all conditions": msg("Clear all conditions"),
  "Remove condition": msg("Remove condition"),
  "Remove group and its conditions": msg("Remove group and its conditions"),
  "Use variables with !, &&, ||, and parentheses.": msg(
    "Use variables with !, &&, ||, and parentheses.",
  ),
  Navigation: msg("Navigation"),
  Terminal: msg("Terminal"),
  "Preview & diff": msg("Preview & diff"),
  "Project scripts": msg("Project scripts"),
  Other: msg("Other"),
  "Korean default": msg("Korean default"),
  "Korean default follows the Korean time format and your device time zone.": msg(
    "Korean default follows the Korean time format and your device time zone.",
  ),
  "Installed.": msg("Installed."),
  Favorites: msg("Favorites"),
  "Browser viewport": msg("Browser viewport"),
  "Browser zoom": msg("Browser zoom"),
  "Browser appearance": msg("Browser appearance"),
  "Recording frame rate": msg("Recording frame rate"),
  "Recording key presses": msg("Recording key presses"),
  "Recording mouse presses": msg("Recording mouse presses"),
  "Floating preview": msg("Floating preview"),
  "Failed to import action.": msg("Failed to import action."),
  "Commands that run in this project's checkout or its worktree, with optional shortcuts.": msg(
    "Commands that run in this project's checkout or its worktree, with optional shortcuts.",
  ),
  "Import scripts": msg("Import scripts"),
  "Import from project configuration": msg("Import from project configuration"),
  "Project configuration file": msg("Project configuration file"),
  "Add actions declared by this checkout without editing them first.": msg(
    "Add actions declared by this checkout without editing them first.",
  ),
  "Add action": msg("Add action"),
  "Different actions across checkouts": msg("Different actions across checkouts"),
  "Narrow the selection above to one checkout to edit its list. Adding an action here adds it to every selected checkout.":
    msg(
      "Narrow the selection above to one checkout to edit its list. Adding an action here adds it to every selected checkout.",
    ),
  "Project configuration file is invalid": msg("Project configuration file is invalid"),
  "Could not read project configuration file": msg("Could not read project configuration file"),
  "The project configuration file could not be parsed, so its actions and icon are ignored. Check the JSON syntax and icon values.":
    msg(
      "The project configuration file could not be parsed, so its actions and icon are ignored. Check the JSON syntax and icon values.",
    ),
  "No actions configured.": msg("No actions configured."),
  setup: msg("setup"),
  "on settle": msg("on settle"),
  "preview · desktop only": msg("preview · desktop only"),
  "Could not load linked environments": msg("Could not load linked environments"),
  "Loading linked environments…": msg("Loading linked environments…"),
  "No linked environments": msg("No linked environments"),
  "Link another machine running Liverary, such as a VPS, so agents here can launch and drive threads there.":
    msg(
      "Link another machine running Liverary, such as a VPS, so agents here can launch and drive threads there.",
    ),
  "Could not forget the link": msg("Could not forget the link"),
  "Expired. Link it again with a new pairing code.": msg(
    "Expired. Link it again with a new pairing code.",
  ),
  "Not answering right now.": msg("Not answering right now."),
  Reachable: msg("Reachable"),
  "Forgetting…": msg("Forgetting…"),
  Forget: msg("Forget"),
  "Could not link the environment": msg("Could not link the environment"),
  Link: msg("Link"),
  "Linking…": msg("Linking…"),
  "Link an environment": msg("Link an environment"),
  "Agents here can then launch, message and wait on threads there. It appears under Authorized clients in that environment's Sharing & access, where it can be revoked.":
    msg(
      "Agents here can then launch, message and wait on threads there. It appears under Authorized clients in that environment's Sharing & access, where it can be revoked.",
    ),
  "Already linked. Linking again renews it with the access you pick.": msg(
    "Already linked. Linking again renews it with the access you pick.",
  ),
  Address: msg("Address"),
  "Pairing code": msg({ context: "settingsCopy.ts" })`Pairing code`,
  "From Sharing & access there, or liverary pair": msg(
    "From Sharing & access there, or liverary pair",
  ),
  "Paste the code": msg({ context: "settingsCopy.ts" })`Paste the code`,
  "Add a project from the sidebar to configure it here.": msg(
    "Add a project from the sidebar to configure it here.",
  ),
  "This project is no longer available.": msg("This project is no longer available."),
  "This checkout is no longer available in the selected project and environment.": msg(
    "This checkout is no longer available in the selected project and environment.",
  ),
  "Project title cannot be empty": msg("Project title cannot be empty"),
  "Failed to rename project": msg("Failed to rename project"),
  "Failed to update project icon": msg("Failed to update project icon"),
  "Failed to remove project": msg("Failed to remove project"),
  Checkouts: msg("Checkouts"),
  "Can't find a setting? Keep this project picked above and hop to any other settings page.": msg(
    "Can't find a setting? Keep this project picked above and hop to any other settings page.",
  ),
  "Shared settings require permission to change every checkout in this group.": msg(
    "Shared settings require permission to change every checkout in this group.",
  ),
  "This connection cannot change this project.": msg("This connection cannot change this project."),
  Name: msg("Name"),
  "The shared name for this project group in the sidebar and thread lists.": msg(
    "The shared name for this project group in the sidebar and thread lists.",
  ),
  "project name": msg("project name"),
  "Project name": msg("Project name"),
  "Project icon": msg("Project icon"),
  "project icon": msg("project icon"),
  "Choose a project icon": msg("Choose a project icon"),
  "Choose icon": msg("Choose icon"),
  "Choose a project icon file": msg("Choose a project icon file"),
  "Choose file": msg("Choose file"),
  Pin: msg("Pin"),
  "Pinned projects come first in project pickers.": msg(
    "Pinned projects come first in project pickers.",
  ),
  "Failed to pin project": msg("Failed to pin project"),
  "Failed to unpin project": msg("Failed to unpin project"),
  "Pin project": msg("Pin project"),
  "Project archive": msg("Project archive"),
  "Archive project": msg("Archive project"),
  "Unarchive project": msg("Unarchive project"),
  "Hidden from project pickers. Threads and files are kept.": msg(
    "Hidden from project pickers. Threads and files are kept.",
  ),
  "Hides the project from project pickers. Threads and files are kept.": msg(
    "Hides the project from project pickers. Threads and files are kept.",
  ),
  "Failed to unarchive project": msg("Failed to unarchive project"),
  "Failed to archive project": msg("Failed to archive project"),
  Danger: msg("Danger"),
  "Remove checkout": msg("Remove checkout"),
  "Remove this project everywhere": msg("Remove this project everywhere"),
  "Remove project": msg({ context: "settingsCopy.ts" })`Remove project`,
  "Deletes the selected machine's checkout entries and their threads. Other machines and files on disk are not touched.":
    msg(
      "Deletes the selected machine's checkout entries and their threads. Other machines and files on disk are not touched.",
    ),
  "Deletes the project entry and its threads. Files on disk are not touched.": msg(
    "Deletes the project entry and its threads. Files on disk are not touched.",
  ),
  "Remove all entries": msg("Remove all entries"),
  "Failed to update network exposure.": msg("Failed to update network exposure."),
  "Could not update network access": msg("Could not update network access"),
  "Failed to configure Tailscale HTTPS.": msg("Failed to configure Tailscale HTTPS."),
  "Could not set up Tailscale HTTPS": msg("Could not set up Tailscale HTTPS"),
  "Failed to disable Tailscale HTTPS.": msg("Failed to disable Tailscale HTTPS."),
  "Could not disable Tailscale HTTPS": msg("Could not disable Tailscale HTTPS"),
  "Failed to revoke pairing link.": msg("Failed to revoke pairing link."),
  "Could not revoke pairing link": msg("Could not revoke pairing link"),
  "Failed to revoke client access.": msg("Failed to revoke client access."),
  "Could not revoke client access": msg("Could not revoke client access"),
  "Other paired clients will need a new pairing link before reconnecting.": msg(
    "Other paired clients will need a new pairing link before reconnecting.",
  ),
  "Failed to revoke other clients.": msg("Failed to revoke other clients."),
  "Could not revoke other clients": msg("Could not revoke other clients"),
  "Failed to remove backend.": msg("Failed to remove backend."),
  "Could not remove backend": msg("Could not remove backend"),
  "Enable network access": msg("Enable network access"),
  "Failed to update WSL backend.": msg("Failed to update WSL backend."),
  "Could not change WSL backend": msg("Could not change WSL backend"),
  "Couldn't load the WSL backend state.": msg("Couldn't load the WSL backend state."),
  "Retrying…": msg("Retrying…"),
  Retry: msg("Retry"),
  "WSL is unavailable, so Windows is running instead. Turn WSL off to clear this preference.": msg(
    "WSL is unavailable, so Windows is running instead. Turn WSL off to clear this preference.",
  ),
  "Switch to Windows": msg("Switch to Windows"),
  "Default distro": msg("Default distro"),
  "Run the selected WSL distro alongside Windows. Projects remain on their current filesystem.":
    msg(
      "Run the selected WSL distro alongside Windows. Projects remain on their current filesystem.",
    ),
  " (default)": msg(" (default)"),
  "WSL only": msg("WSL only"),
  "Run only the WSL backend. Liverary restarts when this changes.": msg(
    "Run only the WSL backend. Liverary restarts when this changes.",
  ),
  "Run WSL only": msg("Run WSL only"),
  "Use Tailscale Serve to expose this backend through a MagicDNS HTTPS URL.": msg(
    "Use Tailscale Serve to expose this backend through a MagicDNS HTTPS URL.",
  ),
  "Enable Tailscale HTTPS": msg("Enable Tailscale HTTPS"),
  "Exposed on all interfaces.": msg("Exposed on all interfaces."),
  "Limited to this machine.": msg("Limited to this machine."),
  "Loading…": msg("Loading…"),
  "This connection cannot view or change network exposure.": msg(
    "This connection cannot view or change network exposure.",
  ),
  "Remote access is already configured. Change network exposure where the server starts.": msg(
    "Remote access is already configured. Change network exposure where the server starts.",
  ),
  "Only this machine can connect. Restart with a non-loopback host for remote pairing.": msg(
    "Only this machine can connect. Restart with a non-loopback host for remote pairing.",
  ),
  "Network exposure information is unavailable.": msg(
    "Network exposure information is unavailable.",
  ),
  "Network exposure changes restart the backend and must be controlled where the server process is launched.":
    msg(
      "Network exposure changes restart the backend and must be controlled where the server process is launched.",
    ),
  "Primary environment": msg("Primary environment"),
  "More actions for this machine": msg("More actions for this machine"),
  "Retry update": msg("Retry update"),
  "Authorized clients": msg("Authorized clients"),
  "This connection can create access links but cannot view authorized clients.": msg(
    "This connection can create access links but cannot view authorized clients.",
  ),
  "Enable network access?": msg("Enable network access?"),
  "Disable network access?": msg("Disable network access?"),
  "Let your other devices connect to Liverary over the network. Pair devices to give them access. Liverary will restart.":
    msg(
      "Let your other devices connect to Liverary over the network. Pair devices to give them access. Liverary will restart.",
    ),
  "Devices connected over your local network will disconnect. Existing tunnels, such as Tailscale HTTPS, keep working. Liverary will restart.":
    msg(
      "Devices connected over your local network will disconnect. Existing tunnels, such as Tailscale HTTPS, keep working. Liverary will restart.",
    ),
  "Restart and enable": msg("Restart and enable"),
  "Restart and disable": msg("Restart and disable"),
  "Turn off WSL and switch back to Windows?": msg("Turn off WSL and switch back to Windows?"),
  "Disable WSL backend?": msg("Disable WSL backend?"),
  "Switch WSL distro?": msg("Switch WSL distro?"),
  "Start the WSL backend": msg("Start the WSL backend"),
  "Run only the WSL backend?": msg("Run only the WSL backend?"),
  "Re-enable the Windows backend?": msg("Re-enable the Windows backend?"),
  "Liverary will restart on the Windows backend. Threads and projects opened against WSL stay safe inside the distro and become available again when you re-enable WSL.":
    msg(
      "Liverary will restart on the Windows backend. Threads and projects opened against WSL stay safe inside the distro and become available again when you re-enable WSL.",
    ),
  "The WSL backend will stop. Threads and projects opened against WSL stay safe inside the distro, but they'll be unavailable in Liverary until you re-enable WSL.":
    msg(
      "The WSL backend will stop. Threads and projects opened against WSL stay safe inside the distro, but they'll be unavailable in Liverary until you re-enable WSL.",
    ),
  "Liverary will restart the WSL backend on the new distro. Sessions still running on the current distro will be interrupted.":
    msg(
      "Liverary will restart the WSL backend on the new distro. Sessions still running on the current distro will be interrupted.",
    ),
  "Run the WSL backend alongside the Windows one, or stop the Windows backend and use only WSL? You can change this later from Settings.":
    msg(
      "Run the WSL backend alongside the Windows one, or stop the Windows backend and use only WSL? You can change this later from Settings.",
    ),
  "Liverary will restart and start only the WSL backend. Your Windows-side projects won't be accessible until you turn this off again.":
    msg(
      "Liverary will restart and start only the WSL backend. Your Windows-side projects won't be accessible until you turn this off again.",
    ),
  "Liverary will restart and bring the Windows backend back up alongside WSL.": msg(
    "Liverary will restart and bring the Windows backend back up alongside WSL.",
  ),
  "Applying…": msg("Applying…"),
  "Use only WSL": msg("Use only WSL"),
  "Run both backends": msg("Run both backends"),
  "Disable WSL": msg("Disable WSL"),
  "Switch distro": msg("Switch distro"),
  "Disable Tailscale HTTPS?": msg("Disable Tailscale HTTPS?"),
  "Liverary will restart the local backend without Tailscale Serve.": msg(
    "Liverary will restart the local backend without Tailscale Serve.",
  ),
  "Set up Tailscale HTTPS?": msg("Set up Tailscale HTTPS?"),
  "Liverary will restart the local backend with Tailscale Serve enabled and ask Tailscale to proxy HTTPS traffic to this backend.":
    msg(
      "Liverary will restart the local backend with Tailscale Serve enabled and ask Tailscale to proxy HTTPS traffic to this backend.",
    ),
  "HTTPS port": msg("HTTPS port"),
  "Enter a port from 1 to 65535.": msg("Enter a port from 1 to 65535."),
  "HTTPS endpoint": msg("HTTPS endpoint"),
  "Pending MagicDNS endpoint": msg("Pending MagicDNS endpoint"),
  Enable: msg("Enable"),
  "No environment selected": msg("No environment selected"),
  "Connect an environment to view its settings and access.": msg(
    "Connect an environment to view its settings and access.",
  ),
  "This app": msg("This app"),
  Server: msg("Server"),
  "Mobile devices that get notifications from your environments.": msg(
    "Mobile devices that get notifications from your environments.",
  ),
  Failures: msg("Failures"),
  Refresh: msg("Refresh"),
  "Could not reach the server": msg("Could not reach the server"),
  "You cannot check secrets on this environment": msg(
    "You cannot check secrets on this environment",
  ),
  "Check that the secret resolves": msg("Check that the secret resolves"),
  "Checking the secret": msg("Checking the secret"),
  "Secret resolved": msg("Secret resolved"),
  "Expo Simulators": msg("Expo Simulators"),
  "Waiting for approval": msg("Waiting for approval"),
  "This provider is not available on this environment.": msg(
    "This provider is not available on this environment.",
  ),
  "save source control providers": msg("save source control providers"),
  "Offer when adding or publishing a project": msg("Offer when adding or publishing a project"),
  "Saved on this device. Select All projects to change it.": msg(
    "Saved on this device. Select All projects to change it.",
  ),
  "Writer model not saved": msg("Writer model not saved"),
  "Enter a valid value. It was not saved.": msg("Enter a valid value. It was not saved."),
  "Expo host not removed everywhere": msg("Expo host not removed everywhere"),
  "Expo host not saved everywhere": msg("Expo host not saved everywhere"),
  Preferences: msg("Preferences"),
  "Screen reader window title": msg("Screen reader window title"),
  "Streaming transcription": msg("Streaming transcription"),
  "Keep awake while agents work": msg("Keep awake while agents work"),
  "No microphone found.": msg("No microphone found."),
  Stop: msg({ context: "settingsCopy.ts" })`Stop`,
  Record: msg("Record"),
  "Record ten seconds and play it back. The audio stays on this device.": msg(
    "Record ten seconds and play it back. The audio stays on this device.",
  ),
  "Discard recording": msg("Discard recording"),
  "Sampling on demand": msg("Sampling on demand"),
  "Screen reader": msg("Screen reader"),
  "Start the window title with the thread's status, like Needs approval, and its name, so screen readers read them first when you switch apps. Taskbars, shared screens, and time trackers see it too.":
    msg(
      "Start the window title with the thread's status, like Needs approval, and its name, so screen readers read them first when you switch apps. Taskbars, shared screens, and time trackers see it too.",
    ),
  "screen reader window title": msg("screen reader window title"),
  "Stop the computer from going to sleep while agents are working, and let it sleep once they finish. Closing a laptop lid still puts it to sleep.":
    msg(
      "Stop the computer from going to sleep while agents are working, and let it sleep once they finish. Closing a laptop lid still puts it to sleep.",
    ),
  "keep awake while agents work": msg("keep awake while agents work"),
  "Add words, separated by commas": msg("Add words, separated by commas"),
  "Drop “um” and “uh” from transcripts.": msg("Drop “um” and “uh” from transcripts."),
  Fastest: msg("Fastest"),
  "Fix punctuation, numbers, lists, and spoken corrections.": msg(
    "Fix punctuation, numbers, lists, and spoken corrections.",
  ),
  Instructions: msg("Instructions"),
  "Most accurate": msg("Most accurate"),
  "Names and terms to spell your way, saved on this device.": msg(
    "Names and terms to spell your way, saved on this device.",
  ),
  "Off by default. Sends the transcript and nearby draft text, never audio, to the cleanup model.":
    msg(
      "Off by default. Sends the transcript and nearby draft text, never audio, to the cleanup model.",
    ),
  "OpenAI handles silence itself.": msg("OpenAI handles silence itself."),
  "Record while held": msg("Record while held"),
  "Say a sentence. Cleanup is skipped, so you see exactly what the model heard.": msg(
    "Say a sentence. Cleanup is skipped, so you see exactly what the model heard.",
  ),
  "Skip silence and background noise before transcribing.": msg(
    "Skip silence and background noise before transcribing.",
  ),
  Smallest: msg("Smallest"),
  "Tap to start, tap to stop": msg("Tap to start, tap to stop"),
  "Tap to toggle, hold to talk": msg("Tap to toggle, hold to talk"),
  "The phrase you say to fix a mistake, like “scratch that”.": msg(
    "The phrase you say to fix a mistake, like “scratch that”.",
  ),
  "The provider detects your language automatically.": msg(
    "The provider detects your language automatically.",
  ),
  "This model doesn’t support native streaming.": msg(
    "This model doesn’t support native streaming.",
  ),
  "Transcribe while recording. Turn off to transcribe after stopping, which may help when live transcription falls behind.":
    msg(
      "Transcribe while recording. Turn off to transcribe after stopping, which may help when live transcription falls behind.",
    ),
  "Used by everyone who dictates on this environment.": msg(
    "Used by everyone who dictates on this environment.",
  ),
  "Voice input uses the first connected microphone in this list.": msg(
    "Voice input uses the first connected microphone in this list.",
  ),
  "Where your speech is turned into text.": msg("Where your speech is turned into text."),
  "Your dictionary": msg("Your dictionary"),
  "Your own instructions for cleanup.": msg("Your own instructions for cleanup."),
  "Saved microphone": msg("Saved microphone"),
  "Microphones, preferred first": msg("Microphones, preferred first"),
  "This sign-in link is not a web address, so it was not opened.": msg(
    "This sign-in link is not a web address, so it was not opened.",
  ),
  "in checkout": msg("in checkout"),
  "Checkout scope": msg("Checkout scope"),
  "Unavailable checkout": msg("Unavailable checkout"),
  "Search checkouts": msg("Search checkouts"),
  "Custom CSS": msg("Custom CSS"),
  "Tab indents. Shift+Tab unindents. Press Escape, then Tab to leave.": msg(
    "Tab indents. Shift+Tab unindents. Press Escape, then Tab to leave.",
  ),
  "Tab moves to the next control.": msg("Tab moves to the next control."),
  "Clear CSS": msg("Clear CSS"),
  "Saved with this theme and included when you export it. Web and desktop only. Rules that load remote files are ignored.":
    msg(
      "Saved with this theme and included when you export it. Web and desktop only. Rules that load remote files are ignored.",
    ),
} as const;

export function localizeSettingsText(text: string): string {
  if (Object.hasOwn(settingsSourceMessages, text))
    return m(settingsSourceMessages[text as keyof typeof settingsSourceMessages]);
  const tunnel = /^Tunnel connected(?: · (\d+) connections?)?(?: · (.+))?$/.exec(text);
  if (tunnel)
    return [
      m(msg("Tunnel connected")),
      ...(tunnel[1] ? [m(msg`${{ value0: String(tunnel[1]) }} connections`)] : []),
      ...(tunnel[2] ? [tunnel[2]] : []),
    ].join(" · ");
  const edgePort = /^Cloudflare's tunnel port \((\d+)\) times out from this machine\.$/.exec(text);
  if (edgePort)
    return m(
      msg`Cloudflare's tunnel port (${{ value0: String(edgePort[1]) }}) times out from this machine.`,
    );
  const exitNode =
    /^Tailscale exit node(?: "(.+)")? is on\. Traffic to Cloudflare goes through it\.$/.exec(text);
  if (exitNode)
    return m(
      msg`Tailscale exit node${{ value0: String(exitNode[1] ? ` “${exitNode[1]}”` : "") }} is on. Traffic to Cloudflare goes through it.`,
    );
  const allowPort =
    /^Allow outbound TCP and UDP port (\d+), or turn off the VPN or firewall that blocks it\.$/.exec(
      text,
    );
  if (allowPort)
    return m(
      msg`Allow outbound TCP and UDP port ${{ value0: String(allowPort[1]) }}, or turn off the VPN or firewall that blocks it.`,
    );
  const exitCommand =
    /^tailscale set --exit-node=   \(or allow outbound (\d+) on that network\)$/.exec(text);
  if (exitCommand)
    return m(
      msg`tailscale set --exit-node=   (or allow outbound ${{ value0: String(exitCommand[1]) }} on that network)`,
    );
  const speechModelDescription = /^(.+) speech-to-text\.$/.exec(text);
  if (speechModelDescription)
    return m(msg`${{ value0: String(speechModelDescription[1]) }} speech-to-text.`);
  return text;
}

export function localizeUnsupportedSpeechReason(text: string): string {
  const speechPlatform = /^voice transcription is not available on (.+)$/.exec(text);
  if (speechPlatform)
    return m(msg`Voice transcription is not available on ${{ value0: String(speechPlatform[1]) }}`);
  return text;
}

export function localizeSourceControlGuidance(text: string): string {
  const translated = localizeSettingsText(text);
  if (translated !== text) return translated;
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
      msg`\`${{ value0: String(architecture[1]) }}\` is built for another CPU architecture, so this ${{ value1: String(architecture[2]) }} machine cannot run it. Remove or replace it. ${{ value2: String(localizeSettingsText(architecture[3]!)) }}`,
    );
  return text;
}

const storageCleanupReasons: Readonly<Record<string, string | Msg>> = {
  "no thread uses this worktree": msg("no thread uses this worktree"),
  "no thread uses this folder, and it isn't a git worktree": msg(
    "no thread uses this folder, and it isn't a git worktree",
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
  const age = /^(inactive|settled) for (\d+)(?: of (\d+))? days$/.exec(normalized);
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
  const ignored = /^(submodule )?has ignored files \((.+)\)$/.exec(normalized);
  if (ignored)
    return m(
      msg`${{ value0: String(ignored[1] ? m(msg("Submodule ")) : "") }}has ignored files (${{ value1: String(ignored[2]) }})`,
    );
  const removed = /^removed (\d+) (browser artifacts|rotated logs)$/.exec(normalized);
  if (removed)
    return m(
      msg`Removed ${{ value1: String(removed[1]) }} ${{
        value0: String(
          removed[2] === "browser artifacts" ? m(msg("Browser artifacts")) : m(msg("Rotated logs")),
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
