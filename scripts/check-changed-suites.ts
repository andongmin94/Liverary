const orchestrationRoot = "apps/server/src/orchestration-v2/";
const stories = "apps/server/stories/";
// These helpers are exercised through a feature's public entry point.
const adapters = orchestrationRoot + "Adapters/";
const claudeSuite = [adapters + "ClaudeAdapter.test.ts"];
const codexSuite = [adapters + "CodexAdapter.test.ts"];
const gitSuite = ["apps/server/src/vcs/GitVcsDriverCore.test.ts"];
const acpSuites = [adapters + "AcpAdapter.test.ts", adapters + "AntigravityAdapter.test.ts"];
const components = "apps/web/src/components/";
const clientRuntime = "packages/client-runtime/src/";
const readAloudSuite = components + "chat/readAloudPlayer.browser.test.tsx";
export const chatViewSuite = components + "ChatView.browser.test.tsx";
const openAppSuites = [
  chatViewSuite,
  components + "ChatView.previewAttach.browser.test.tsx",
  components + "chat/DraftHeroHeadline.browser.test.tsx",
  components + "Sidebar.search.browser.test.tsx",
  components + "Sidebar.shortcuts.browser.test.tsx",
];
const filePanelSuites = [chatViewSuite, components + "ChatView.fileSaves.browser.test.tsx"];
export const featureSuites: Readonly<Record<string, readonly string[]>> = {
  "apps/server/src/mcp/toolkits/pullRequests/tools.ts": [
    "apps/server/src/mcp/toolkits/pullRequests/handlers.test.ts",
  ],
  [orchestrationRoot + "projectionEventWriter.ts"]: [orchestrationRoot + "ProjectionStore.test.ts"],
  [orchestrationRoot + "projectionHistoryReads.ts"]: [
    orchestrationRoot + "ProjectionStore.test.ts",
    orchestrationRoot + "threadHistoryPaging.test.ts",
  ],
  [orchestrationRoot + "projectionRecovery.ts"]: [orchestrationRoot + "ProjectionRecovery.test.ts"],
  [orchestrationRoot + "projectionShellReads.ts"]: [orchestrationRoot + "ProjectionStore.test.ts"],
  [orchestrationRoot + "projectionThreadReads.ts"]: [orchestrationRoot + "ProjectionStore.test.ts"],
  [orchestrationRoot + "ProviderRuntimeRecoveryService.ts"]: [
    "apps/server/stories/RestartAndRecovery.story.ts",
    orchestrationRoot + "ProjectionRecovery.test.ts",
  ],
  [orchestrationRoot + "ProviderTurnStartService.ts"]: [
    "apps/server/stories/ProviderTurnStart.story.ts",
    orchestrationRoot + "providerTurnStartBaseline.test.ts",
  ],
  [orchestrationRoot + "RunExecutionService.ts"]: ["apps/server/stories/RunExecution.story.ts"],
  [orchestrationRoot + "runStopCommands.ts"]: [orchestrationRoot + "ThreadStop.test.ts"],
  "apps/server/src/provider/ClaudeProvider.ts": [
    "apps/server/src/provider/ProviderRegistry.test.ts",
    "apps/server/src/provider/ClaudeCapabilitiesProbe.test.ts",
  ],
  "apps/server/src/resourceTelemetry/NativeTelemetryClient.ts": [
    "apps/server/src/diagnostics/ProcessDiagnostics.test.ts",
    "apps/server/src/resourceTelemetry/HostResources.test.ts",
  ],
  "apps/server/src/server.ts": ["apps/server/src/serverRuntimeStartup.test.ts"],
  "apps/server/src/workflows/workflow.ts": [
    "apps/server/src/workflows/WorkflowRuntime.test.ts",
    "apps/server/src/workflows/Workflows.test.ts",
  ],
  "apps/server/src/workflows/WorkflowEngine.ts": [
    "apps/server/src/workflows/WorkflowRuntime.test.ts",
    "apps/server/src/workflows/Workflows.test.ts",
  ],
  [components + "BranchPicker.tsx"]: [
    components + "WorktreeBaseBranchPicker.browser.test.tsx",
    components + "chat/ThreadDetailsPanel.browser.test.tsx",
  ],
  [components + "BranchToolbarBranchSelector.tsx"]: [
    components + "chat/ThreadDetailsPanel.browser.test.tsx",
    components + "BranchToolbar.logic.test.ts",
    components + "Sidebar.browser.test.tsx",
  ],
  [components + "chat/ChatComposer.tsx"]: [
    chatViewSuite,
    components + "ChatView.previewAttach.browser.test.tsx",
  ],
  [components + "chat/ChatRightPanel.tsx"]: [
    components + "RightPanelTabs.browser.test.tsx",
    components + "ChatView.fileSaves.browser.test.tsx",
  ],
  [components + "chat/HighlightedTokens.tsx"]: [
    clientRuntime + "work-log/embeddedScripts.test.ts",
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/ModelPickerContent.tsx"]: [
    "apps/web/src/modelSelection.test.ts",
    chatViewSuite,
  ],
  [components + "chat/ThreadSubagentsPanel.tsx"]: [
    clientRuntime + "state/threadSubagents.test.ts",
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/ThreadWorkspaceReaders.tsx"]: [
    components + "chat/ThreadDetailsPanel.browser.test.tsx",
    components + "ChatView.fileSaves.browser.test.tsx",
  ],
  [components + "chat/TimelineUserMessageRow.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/TimelineWorkEntryRow.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "files/epubPreview.ts"]: [components + "files/FilePreviewPanel.test.ts"],
  [components + "files/extendedDocumentPreview.ts"]: [
    components + "files/FilePreviewPanel.test.ts",
  ],
  [components + "onboarding/WelcomeAgentSetup.tsx"]: [
    components + "onboarding/WelcomePage.agents.browser.test.tsx",
  ],
  "apps/web/src/commandPaletteStore.ts": [
    components + "CommandPalette.logic.test.ts",
    components + "CommandPalette.browser.test.tsx",
  ],
  "apps/web/src/state/pullRequestListQueries.ts": [
    "apps/web/src/state/pullRequests.test.ts",
    components + "pullRequest/PullRequestMarkdownEditor.browser.test.tsx",
  ],
  [components + "pullRequest/pullRequestRow.logic.ts"]: [
    components + "pullRequest/pullRequestList.logic.test.ts",
  ],
  [components + "appearanceOptions.ts"]: [
    "apps/web/src/shortcuts/commandPaletteCommands.browser.test.tsx",
    components + "CommandPalette.browser.test.tsx",
  ],
  [components + "CommandPaletteThemeItems.tsx"]: [components + "CommandPalette.browser.test.tsx"],
  [components + "chat/WatchedPullRequests.tsx"]: [
    components + "chat/ThreadDetailsPanel.browser.test.tsx",
  ],
  [components + "pullRequest/PullRequestMarkdownTextarea.tsx"]: [
    components + "pullRequest/PullRequestMarkdownEditor.browser.test.tsx",
  ],
  [components + "OpenCommandPaletteDialog.tsx"]: [components + "CommandPalette.browser.test.tsx"],
  [components + "pullRequest/PullRequestsPage.tsx"]: [
    "packages/client-runtime/stories/PullRequests.story.ts",
    components + "pullRequest/pullRequestList.logic.test.ts",
  ],
  [components + "settings/ReadAloudSettingsSection.tsx"]: [
    components + "settings/VoiceSettingsPanel.browser.test.tsx",
    clientRuntime + "readAloud.test.ts",
  ],
  [components + "settings/SidebarRowLayoutRow.tsx"]: [
    components + "settings/SidebarNavigationSettings.browser.test.tsx",
    "packages/shared/src/sidebarRowLayout.test.ts",
  ],
  [components + "settings/ThemeEditorPanel.tsx"]: [
    components + "settings/themeInspector.browser.test.ts",
    components + "settings/ThemeImportDialog.browser.test.tsx",
  ],
  [components + "settings/ThemeSettings.tsx"]: [
    "apps/web/src/hooks/useTheme.browser.test.ts",
    "apps/web/src/themeCss.browser.test.ts",
  ],
  [components + "settings/ToolsSettingsPanel.tsx"]: [
    clientRuntime + "toolsSettings.test.ts",
    clientRuntime + "toolsMatrix.test.ts",
  ],
  [components + "sidebar/SidebarThreadRow.tsx"]: [components + "Sidebar.browser.test.tsx"],
  [components + "usage/UsagePage.tsx"]: [
    components + "usage/UsageLimitsPooled.browser.test.tsx",
    clientRuntime + "state/usage.test.ts",
  ],
  [components + "workflows/WorkflowRunFeed.tsx"]: [
    components + "workflows/WorkflowInbox.browser.test.tsx",
  ],
  "apps/web/src/lib/composerDraftImageStorage.ts": ["apps/web/src/composerDraftStore.test.ts"],
  "apps/web/src/lib/storage.ts": [
    "apps/web/src/composerDraftStore.test.ts",
    "apps/web/src/rightPanelStore.test.ts",
    "apps/web/src/promptStashStore.test.ts",
    components + "pullRequest/pullRequestReviewStore.test.ts",
  ],
  [clientRuntime + "composerEditor/richTextDoc.ts"]: [
    "apps/web/src/composer-rich-text-doc.test.ts",
  ],
  [clientRuntime + "state/environmentShells.ts"]: [clientRuntime + "state/shell-sync.test.ts"],
  [clientRuntime + "state/environmentThreads.ts"]: [
    clientRuntime + "state/threads-sync.test.ts",
    clientRuntime + "state/threads-atoms.test.ts",
  ],
  [clientRuntime + "work-log/liveraryToolSentences.ts"]: [
    clientRuntime + "liveraryToolSummary.test.ts",
  ],
  "packages/contracts/src/environmentHttp.ts": [
    clientRuntime + "rpc/http.test.ts",
    "apps/server/src/http.test.ts",
  ],
  "packages/contracts/src/ipc.ts": [
    "apps/desktop/src/snapShot/DesktopSnapShot.test.ts",
    components + "desktop/SnapShotCoordinator.browser.test.ts",
  ],
  "packages/contracts/src/orchestratorMcp.ts": [
    "apps/server/src/mcp/OrchestratorMcpService.test.ts",
    "apps/server/src/mcp/OrchestratorMcpToolkit.integration.test.ts",
  ],
  "packages/provider-acp/src/server/AcpSessionRuntime.ts": acpSuites,
  "packages/shared/src/composerContextReferences.ts": [
    "packages/provider-acp/src/server/adapter.test.ts",
  ],
  "packages/provider-core/src/server/IdAllocator.ts": codexSuite,
  "packages/provider-core/src/server/ProviderAdapter.ts": [
    orchestrationRoot + "Adapters/CodexAdapter.test.ts",
    orchestrationRoot + "Adapters/ClaudeAdapter.test.ts",
    orchestrationRoot + "Adapters/AcpAdapter.test.ts",
    orchestrationRoot + "Adapters/AntigravityAdapter.test.ts",
  ],
  "packages/shared/src/markdownClipboard.ts": [
    "apps/web/src/markdown-clipboard.test.ts",
    "apps/web/src/markdown-clipboard.browser.test.ts",
  ],
  "packages/shared/src/terminalScreen.ts": ["packages/shared/src/terminalOutput.test.ts"],
  "packages/source-control-core/src/shared/definition.ts": [
    "packages/source-control-github/src/shared/definition.test.ts",
    "packages/source-control-gitlab/src/shared/definition.test.ts",
  ],
  "packages/terminal-ghostty/src/core.ts": ["apps/web/src/terminal/ghostty/core.test.ts"],
  "packages/terminal-ghostty/src/surface.ts": ["apps/web/src/terminal/ghostty/surface.test.ts"],
  "apps/server/src/vcs/gitRepositoryState.ts": [
    ...gitSuite,
    "packages/shared/src/KeyedLock.test.ts",
  ],
  [orchestrationRoot + "Orchestrator.ts"]: [orchestrationRoot + "guestMessages.test.ts"],
  [adapters + "codexApproval.ts"]: codexSuite,
  "packages/provider-acp/src/server/acpMcpContext.ts": [
    ...acpSuites,
    "packages/provider-acp/src/server/adapter.test.ts",
  ],
  [adapters + "ClaudeAdapterSupport.ts"]: claudeSuite,
  [adapters + "claudeTasks.ts"]: claudeSuite,
  [adapters + "claudeToolResults.ts"]: claudeSuite,
  [adapters + "CodexAdapterSupport.ts"]: codexSuite,
  "apps/server/src/scheduledTasks/webhookDedupe.ts": [
    "apps/server/src/scheduledTasks/ScheduledTaskService.webhook.test.ts",
  ],
  "apps/server/src/scheduledTasks/webhookUrlToken.ts": [
    "apps/server/src/mcp/OrchestratorMcpService.activity.test.ts",
    orchestrationRoot + "ThreadSearch.test.ts",
  ],
  "apps/web/src/composerDraftSnapshot.ts": ["apps/web/src/composerDraftStore.test.ts"],
  [components + "chat/stashAttachments.ts"]: [
    components + "chat/useComposerStash.browser.test.tsx",
  ],
  "apps/web/src/composerDraftMerge.ts": ["apps/web/src/composerDraftStore.test.ts"],
  "apps/web/src/composerDraftStorage.ts": ["apps/web/src/composerDraftStore.test.ts"],
  "apps/web/src/composerDraftMigration.ts": ["apps/web/src/composerDraftStore.test.ts"],
  [components + "chat/chatViewSend.ts"]: [chatViewSuite, components + "ChatView.logic.test.ts"],
  [components + "chat/composerSendFailure.ts"]: [chatViewSuite],
  "apps/web/src/lib/observeResize.ts": [
    chatViewSuite,
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [adapters + "claudeWorkflowMembers.ts"]: claudeSuite,
  [adapters + "claudeAssistantStream.ts"]: claudeSuite,
  [adapters + "claudeMcpApps.ts"]: claudeSuite,
  [adapters + "codexThreadConfig.ts"]: codexSuite,
  "packages/provider-acp/src/server/promptUsage.ts": acpSuites,
  "packages/provider-acp/src/server/sessionCapabilities.ts": acpSuites,
  [adapters + "codexPlanProjection.ts"]: codexSuite,
  "packages/provider-acp/src/server/textStream.ts": [
    ...acpSuites,
    "packages/provider-acp/src/server/adapter.test.ts",
  ],
  [adapters + "claudeRequestPolicy.ts"]: claudeSuite,
  [adapters + "claudeSessionHistory.ts"]: claudeSuite,
  [adapters + "claudeBackgroundTasks.ts"]: claudeSuite,
  [adapters + "claudeUsageLimits.ts"]: claudeSuite,
  [adapters + "codexToolProjection.ts"]: codexSuite,
  [adapters + "codexAppServerProcess.ts"]: codexSuite,
  [adapters + "codexAppServerLifecycle.ts"]: codexSuite,
  [adapters + "codexProtocolLog.ts"]: codexSuite,
  [adapters + "codexRequestArtifacts.ts"]: codexSuite,
  [adapters + "codexTurnFailures.ts"]: codexSuite,
  "apps/server/src/vcs/GitTrace2.ts": gitSuite,
  "apps/server/src/vcs/GitRefViews.ts": gitSuite,
  "apps/server/src/vcs/GitRemoteRefs.ts": gitSuite,
  "packages/provider-acp/src/server/turnItemKey.ts": acpSuites,
  "packages/shared/src/markdownCode.ts": [
    "packages/shared/src/composerContextReferences.test.ts",
    "packages/provider-acp/src/server/adapter.test.ts",
  ],
  "packages/provider-acp/src/server/turnSettlement.ts": acpSuites,
  "packages/provider-acp/src/server/sessionSnapshot.ts": acpSuites,
  "apps/web/src/composerDraftHydration.ts": ["apps/web/src/composerDraftStore.test.ts"],
  [components + "chat/useChatThreadState.ts"]: [chatViewSuite],
  [components + "useSidebarLookups.ts"]: [components + "Sidebar.browser.test.tsx"],
  "packages/provider-acp/src/server/agentTerminals.ts": acpSuites,
  "packages/provider-acp/src/server/permissionOptions.ts": acpSuites,
  "packages/provider-acp/src/server/adapter.ts": acpSuites,
  "packages/provider-acp/src/server/toolProjection.ts": acpSuites,
  "packages/provider-acp/src/server/subagentTranscript.ts": acpSuites,
  // Controlled file and recording chips are restored through the full chat composer.
  [components + "ComposerPromptEditorTiptap.tsx"]: [
    chatViewSuite,
    components + "ChatView.previewAttach.browser.test.tsx",
  ],
  [components + "chat/useChatFileSurfaces.ts"]: filePanelSuites,
  "apps/web/test/disabledLocalEnvironment.ts": [
    components + "ComposerPromptEditorTiptap.input.browser.test.tsx",
    components + "ComposerPromptEditorTiptap.citationDraft.browser.test.tsx",
    components + "ComposerPromptEditorTiptap.ios.browser.test.tsx",
    components + "RightPanelTabs.browser.test.tsx",
    components + "chat/ThreadDetailsPanel.browser.test.tsx",
    components + "chat/timelineViewport.browser.test.tsx",
    components + "chat/ComposerAttachmentStrip.browser.test.tsx",
  ],
  "apps/web/test/openApp.tsx": openAppSuites,
  "apps/web/test/fakeEnvironment.ts": [
    ...openAppSuites,
    components + "ChatView.fileSaves.browser.test.tsx",
  ],
  "apps/web/src/composerDraftModel.ts": [
    "apps/web/src/modelSelection.test.ts",
    "apps/web/src/composerDraftStore.test.ts",
  ],
  "apps/web/src/components/chat/MermaidDiagram.tsx": [
    "apps/web/src/components/files/AttachmentFilePreview.browser.test.tsx",
  ],
  "apps/web/scripts/verify-eager-chunks.ts": ["scripts/verify-eager-chunks.test.ts"],
  "apps/desktop/src/main.ts": [
    "apps/desktop/src/app/DesktopLifecycle.test.ts",
    "apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts",
  ],
  "apps/desktop/src/preload.ts": ["apps/desktop/src/ipc/DesktopIpc.test.ts"],
  "apps/server/src/device/DeviceHubOperations.ts": ["apps/server/src/device/DeviceService.test.ts"],
  "apps/server/src/htmlRender/headlessChrome.ts": ["apps/server/src/htmlRender/HtmlRender.test.ts"],
  "apps/server/src/mcp/StdioMcp.ts": ["apps/server/src/mcp/McpGateway.test.ts"],
  [adapters + "claudePreparedCompaction.ts"]: claudeSuite,
  [adapters + "claudeProcess.ts"]: [adapters + "ClaudeAgentSdkQueryRunner.test.ts"],
  [adapters + "ClaudeQueryFake.ts"]: claudeSuite,
  [adapters + "claudePlanProjection.ts"]: claudeSuite,
  [adapters + "claudeSdkMessages.ts"]: claudeSuite,
  [adapters + "claudeQueryOptions.ts"]: claudeSuite,
  [adapters + "claudeToolCalls.ts"]: claudeSuite,
  [adapters + "CodexFakeClient.ts"]: codexSuite,
  [orchestrationRoot + "BackgroundCompactionService.ts"]: [
    orchestrationRoot + "BackgroundCompaction.test.ts",
  ],
  [orchestrationRoot + "delegatedTaskCommands.ts"]: [stories + "DelegatedTasks.story.ts"],
  [orchestrationRoot + "delegatedTaskLifecycle.ts"]: [
    stories + "DelegatedTasks.story.ts",
    stories + "RestartAndRecovery.story.ts",
  ],
  [orchestrationRoot + "delegatedTaskRecovery.ts"]: [
    stories + "RestartAndRecovery.story.ts",
    stories + "DelegatedTasks.story.ts",
  ],
  [orchestrationRoot + "DelegateLaunches.ts"]: [orchestrationRoot + "EffectWorker.test.ts"],
  [orchestrationRoot + "messageContext.ts"]: [
    stories + "ThreadFork.story.ts",
    stories + "ProviderSwitch.story.ts",
  ],
  [orchestrationRoot + "messageDelivery.ts"]: [
    stories + "QueueAndHolds.story.ts",
    stories + "RunExecution.story.ts",
  ],
  [orchestrationRoot + "messageDispatch.ts"]: [
    stories + "RunExecution.story.ts",
    stories + "QueueAndHolds.story.ts",
  ],
  [orchestrationRoot + "messageProjection.ts"]: [
    stories + "QueueAndHolds.story.ts",
    stories + "RestartAndRecovery.story.ts",
  ],
  [orchestrationRoot + "messageSearchIndex.ts"]: [orchestrationRoot + "ThreadSearch.test.ts"],
  [orchestrationRoot + "messageSteering.ts"]: [stories + "SteeringAndStop.story.ts"],
  [orchestrationRoot + "projectionShell.ts"]: [orchestrationRoot + "ProjectionStore.test.ts"],
  [orchestrationRoot + "projectionTimeline.ts"]: [orchestrationRoot + "ProjectionStore.test.ts"],
  [orchestrationRoot + "projectionTurnFolds.ts"]: [orchestrationRoot + "ProjectionStore.test.ts"],
  [orchestrationRoot + "projectionWindow.ts"]: [
    orchestrationRoot + "ProjectionStore.test.ts",
    orchestrationRoot + "threadHistoryPaging.test.ts",
  ],
  [orchestrationRoot + "ProviderTurnControlService.ts"]: [
    orchestrationRoot + "EffectWorker.test.ts",
    stories + "SteeringAndStop.story.ts",
  ],
  [orchestrationRoot + "queuedRunCommands.ts"]: [stories + "QueueAndHolds.story.ts"],
  [orchestrationRoot + "queuedRunStarter.ts"]: [
    stories + "QueueAndHolds.story.ts",
    stories + "ProviderTurnStart.story.ts",
  ],
  [orchestrationRoot + "runReactions.ts"]: [stories + "RunExecution.story.ts"],
  [orchestrationRoot + "runSettlement.ts"]: [
    stories + "RunExecution.story.ts",
    stories + "QueueAndHolds.story.ts",
  ],
  [orchestrationRoot + "steeringPlan.ts"]: [stories + "SteeringAndStop.story.ts"],
  [orchestrationRoot + "threadMutationCommands.ts"]: [
    stories + "ThreadLifecycle.story.ts",
    stories + "SteeringAndStop.story.ts",
  ],
  [orchestrationRoot + "threadMutationPlan.ts"]: [
    stories + "ThreadLifecycle.story.ts",
    stories + "ThreadFork.story.ts",
  ],
  "apps/server/src/persistence/AuthSessions.ts": ["apps/server/src/auth/SessionStore.test.ts"],
  "apps/server/src/policy/managedProviders.ts": [
    "apps/server/src/policy/ManagedPolicy.test.ts",
    "apps/server/src/provider/ProviderRegistry.test.ts",
  ],
  "apps/server/src/policy/managedSettings.ts": ["apps/server/src/policy/ManagedPolicy.test.ts"],
  "apps/server/src/provider/Drivers/ClaudeDriver.ts": [
    "apps/server/src/provider/ProviderInstanceRegistry.test.ts",
  ],
  "apps/server/src/speech/cleanup/itn.ts": ["apps/server/src/speech/cleanup/clock.test.ts"],
  "apps/server/src/speech/cleanup/itnCode.ts": ["apps/server/src/speech/cleanup/clock.test.ts"],
  "apps/server/src/speech/cleanup/safety.ts": ["apps/server/src/speech/cleanup/clock.test.ts"],
  "apps/server/src/vcs/checkpointCaptureIndex.ts": [
    "apps/server/src/storageCleanup.test.ts",
    "apps/server/src/git/GitManager.test.ts",
  ],
  "apps/server/src/vcs/gitDiagnostics.ts": gitSuite,
  "apps/server/src/vcs/gitCommandRunner.ts": gitSuite,
  "apps/server/src/vcs/gitCommandOutput.ts": gitSuite,
  "apps/server/src/vcs/gitCommitStaging.ts": gitSuite,
  "apps/server/src/vcs/gitReviewFingerprints.ts": gitSuite,
  "apps/server/src/vcs/GitVcsDriverService.ts": [
    "apps/server/src/git/GitManager.test.ts",
    "apps/server/src/vcs/GitVcsDriverCore.test.ts",
  ],
  "apps/server/src/workflows/stepServices.ts": ["apps/server/src/workflows/Workflows.test.ts"],
  "apps/server/src/workflows/workflowAgent.ts": ["apps/server/src/workflows/Workflows.test.ts"],
  "apps/server/src/workspace/restoreMissingWorktree.ts": [
    orchestrationRoot + "ProviderTurnStartWorkspace.test.ts",
  ],
  "apps/web/src/browser/HostedBrowserWebview.tsx": [
    "apps/web/src/browser/ElectronBrowserHost.browser.test.tsx",
  ],
  [components + "AddProjectToMachineForm.tsx"]: [
    components + "AddProjectToMachineDialog.browser.test.tsx",
  ],
  [components + "chat/ChatMarkdownMedia.tsx"]: [components + "ChatMarkdown.browser.test.tsx"],
  [components + "chat/ImageAnnotationOverlay.tsx"]: [
    components + "chat/ExpandedImageDialog.browser.test.tsx",
    components + "chat/ComposerAttachmentStrip.browser.test.tsx",
  ],
  [components + "chat/LinkRequestCard.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/MarkdownMermaidCodeBlock.tsx"]: [
    components + "ChatMarkdown.browser.test.tsx",
  ],
  [components + "chat/MarkdownFileLink.tsx"]: [components + "ChatMarkdown.browser.test.tsx"],
  [components + "chat/SecretRequestCard.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/SideThreadPane.tsx"]: [
    chatViewSuite,
    components + "workflows/WorkflowInbox.browser.test.tsx",
  ],
  [components + "chat/TimelineMinimap.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/TimelineWorkGroupRows.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/TraitsPicker.tsx"]: [
    components + "chat/ComposerModelEffort.browser.test.tsx",
  ],
  [components + "chat/useComposerMenuItems.ts"]: [chatViewSuite],
  [components + "chat/useComposerPaste.ts"]: [
    chatViewSuite,
    components + "ComposerPromptEditorTiptap.input.browser.test.tsx",
  ],
  [components + "chat/usePendingThreadRequests.ts"]: [
    components + "chat/ComposerPendingUserInputPanel.navigation.browser.test.tsx",
    chatViewSuite,
  ],
  [components + "chat/UserMessageContextChips.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
    components + "chat/QueuedRunsControl.browser.test.tsx",
  ],
  [components + "chat/useChatTurnActions.ts"]: [chatViewSuite],
  [components + "chat/useSideChat.ts"]: [chatViewSuite],
  [components + "chat/useThreadParent.ts"]: [chatViewSuite],
  [components + "chat/useTimelineFollow.ts"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/V2ItemInspector.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/V2LifecycleRow.tsx"]: [components + "chat/MessagesTimeline.browser.test.tsx"],
  [components + "device/DeviceToolsPanel.tsx"]: [
    components + "device/DevicePanel.browser.test.tsx",
  ],
  [components + "files/LazySourcePreview.tsx"]: [
    components + "files/AttachmentFilePreview.browser.test.tsx",
    components + "composerContextPresentation.test.ts",
  ],
  [components + "files/BinaryViewer.tsx"]: [
    components + "files/AttachmentFilePreview.browser.test.tsx",
  ],
  [components + "files/office/Spreadsheet.tsx"]: [
    components + "files/office/sheet-resize.browser.test.ts",
  ],
  [components + "files/sourceSelection.ts"]: [
    components + "diffs/AnnotatableCodeView.browser.test.tsx",
    components + "diffs/StyledDiffCodeView.browser.test.tsx",
  ],
  [components + "files/VirtualTablePreview.tsx"]: [
    components + "files/AttachmentFilePreview.browser.test.tsx",
    components + "files/AttachmentFilePreview.office.browser.test.tsx",
  ],
  [components + "Icons.tsx"]: [components + "RightPanelTabs.browser.test.tsx"],
  [components + "JetBrainsIcons.tsx"]: [components + "chat/OpenInPicker.browser.test.tsx"],
  [components + "preview/ThreadPreviewMiniPlayer.tsx"]: [chatViewSuite],
  [components + "pullRequest/PullRequestActionsMenu.tsx"]: [
    components + "pullRequest/PullRequestDetailPanel.activity.browser.test.tsx",
    components + "pullRequest/PullRequestDetailPanel.permissions.browser.test.tsx",
  ],
  [components + "pullRequest/PullRequestDetailActions.tsx"]: [
    components + "pullRequest/PullRequestDetailPanel.activity.browser.test.tsx",
    components + "pullRequest/PullRequestDetailPanel.permissions.browser.test.tsx",
  ],
  [components + "pullRequest/PullRequestGhosts.tsx"]: [
    components + "pullRequest/PullRequestDetailPanel.activity.browser.test.tsx",
    components + "pullRequest/PullRequestSummaryTab.browser.test.tsx",
  ],
  [components + "pullRequest/PullRequestListFilters.tsx"]: [
    components + "pullRequest/pullRequestList.logic.test.ts",
    clientRuntime + "pullRequestQuery.test.ts",
  ],
  [components + "pullRequest/pullRequestPresentation.tsx"]: [
    components + "ThreadStatusIndicators.linkedPr.browser.test.tsx",
    components + "pullRequest/PullRequestDetailPanel.activity.browser.test.tsx",
  ],
  [components + "pullRequest/ThreadPullRequestsPanel.tsx"]: [
    clientRuntime + "threadPullRequests.test.ts",
  ],
  [components + "settings/AppearanceSettingsPanel.tsx"]: [
    "apps/web/src/hooks/useTheme.browser.test.ts",
    components + "settings/ThemeImportDialog.browser.test.tsx",
  ],
  [components + "settings/ArchivedThreadsPanel.tsx"]: [
    clientRuntime + "state/archivedThreads.test.ts",
  ],
  [components + "settings/BrowserImportWizard.tsx"]: [
    "apps/desktop/src/preview/BrowserImport/BrowserImport.test.ts",
    components + "settings/IntegrationsSettings.logic.test.ts",
  ],
  [components + "settings/DeviceSourcesSettings.tsx"]: [
    components + "settings/IntegrationsSettings.logic.test.ts",
  ],
  [components + "settings/EnvironmentsMapDetails.tsx"]: [
    components + "settings/EnvironmentsMap.browser.test.tsx",
  ],
  [components + "settings/LinkedEnvironmentsSettings.tsx"]: [
    components + "settings/LinkEnvironmentDialog.browser.test.tsx",
  ],
  [components + "settings/McpServerDialog.tsx"]: [clientRuntime + "mcpServerForm.test.ts"],
  [components + "settings/ProjectIconPickerDialog.tsx"]: [
    components + "settings/ProjectSettingsPanel.browser.test.tsx",
  ],
  [components + "settings/ProviderAuthenticationSection.tsx"]: [
    components + "settings/ProviderSetupSection.browser.test.tsx",
  ],
  [components + "settings/ProviderSettingsForm.tsx"]: [
    components + "settings/AddProviderInstanceDialog.environment.browser.test.tsx",
    clientRuntime + "providerSettingsForm.test.ts",
  ],
  [components + "settings/SavedEnvironmentRows.tsx"]: [
    components + "settings/EnvironmentsMap.browser.test.tsx",
  ],
  [components + "settings/settingsLayout.tsx"]: [
    components + "settings/FoldedSettingsSection.browser.test.tsx",
    components + "settings/ProviderSettingsPanel.environment.browser.test.tsx",
  ],
  [components + "settings/SettingsScopeSentence.tsx"]: [
    components + "settings/ProviderSettingsPanel.environment.browser.test.tsx",
    components + "settings/settingsScope.test.ts",
  ],
  [components + "settings/SnoozePresetsSettings.tsx"]: [
    clientRuntime + "state/customSnooze.test.ts",
  ],
  [components + "settings/SourceControlSettings.tsx"]: [
    components + "settings/SourceControlAccountSettings.logic.test.ts",
    "apps/web/src/state/sourceControlActions.test.ts",
  ],
  [components + "settings/SourceControlWritingSettings.tsx"]: [
    "apps/web/src/state/sourceControlActions.test.ts",
  ],
  [components + "settings/TextGeneratorsSettings.tsx"]: [
    components + "settings/ProviderSettingsPanel.environment.browser.test.tsx",
  ],
  [components + "sidebar/SidebarThreadGroup.tsx"]: [components + "Sidebar.browser.test.tsx"],
  [components + "useSidebarThreads.ts"]: [components + "Sidebar.browser.test.tsx"],
  [components + "ui/shared-tooltip.tsx"]: [components + "ui/tooltip.browser.test.tsx"],
  [components + "usage/UsagePriceOverrides.tsx"]: [
    components + "usage/usagePriceForm.test.ts",
    components + "usage/usagePriceTable.test.ts",
  ],
  [components + "usage/UsageProviderChart.tsx"]: [
    clientRuntime + "state/usage.test.ts",
    "packages/shared/src/usageFormat.test.ts",
  ],
  [components + "chat/TimelineAssistantRows.tsx"]: [
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  [components + "chat/ReadAloudButton.tsx"]: [readAloudSuite],
  [components + "chat/ReadAloudBar.tsx"]: [readAloudSuite],
  [components + "chat/ReadAloudStatus.tsx"]: [readAloudSuite],
  "apps/web/src/speech/readAloud.ts": [
    readAloudSuite,
    components + "ChatMarkdown.browser.test.tsx",
  ],
  [components + "chat/readAloudPlayer.ts"]: [components + "chat/MessagesTimeline.browser.test.tsx"],
  [components + "chat/useReadAloudPlayer.ts"]: [
    readAloudSuite,
    components + "chat/MessagesTimeline.browser.test.tsx",
  ],
  "apps/web/src/speech/readAloudHighlight.ts": [components + "ChatMarkdown.browser.test.tsx"],
  "apps/web/src/speech/runEnvironmentSpeech.ts": [
    "apps/web/src/speech/browserVoiceInput.browser.test.ts",
    components + "settings/VoiceSettingsPanel.browser.test.tsx",
  ],
  [components + "chat/ComposerBanner.tsx"]: [
    components + "chat/ComposerBannerStack.browser.test.tsx",
    readAloudSuite,
  ],
  [components + "chat/ApprovalText.tsx"]: [components + "chat/MessagesTimeline.browser.test.tsx"],
  "apps/web/src/speech/voiceInputSession.ts": [
    "apps/web/src/speech/useEnvironmentSpeechInput.browser.test.tsx",
  ],
  [clientRuntime + "composerEditor/listContinuation.ts"]: [
    "apps/web/src/composer-list-continuation.test.ts",
  ],
  [clientRuntime + "composerEditor/markdownSource.ts"]: [
    components + "composerAttachmentInsertion.test.ts",
    components + "ComposerPromptEditorTiptap.input.browser.test.tsx",
  ],
  [clientRuntime + "device/duoViewer.ts"]: [
    components + "device/DeviceStreamView.browser.test.tsx",
    clientRuntime + "device/duoScene.test.ts",
  ],
  [clientRuntime + "rpc/backgroundActivity.ts"]: [
    "apps/web/src/lib/backgroundActivityReporter.test.ts",
  ],
  [clientRuntime + "state/environmentServers.ts"]: [
    clientRuntime + "state/server.test.ts",
    clientRuntime + "state/serverUsage.test.ts",
  ],
  [clientRuntime + "state/models.ts"]: [
    "apps/web/src/modelSelection.test.ts",
    clientRuntime + "providerModels.test.ts",
  ],
  [clientRuntime + "state/pullRequestRouting.ts"]: [clientRuntime + "state/pullRequests.test.ts"],
  [clientRuntime + "state/threadHistoryAutoLoad.ts"]: [
    clientRuntime + "state/threadHistoryMerge.test.ts",
  ],
  [clientRuntime + "state/threadSettled.ts"]: [
    clientRuntime + "state/threadShell.test.ts",
    clientRuntime + "state/threadSnoozed.test.ts",
  ],
  [clientRuntime + "state/vcs.ts"]: [clientRuntime + "state/vcsAction.test.ts"],
  "packages/contracts/src/git.ts": ["apps/server/src/git/GitManager.test.ts"],
  "packages/contracts/src/issue.ts": ["apps/server/src/issue/IssueService.test.ts"],
  "packages/contracts/src/resourceTelemetry.ts": [
    "apps/server/src/resourceTelemetry/ResourceTelemetry.test.ts",
  ],
  "packages/effect-acp/src/agent.ts": [
    "packages/effect-acp/src/protocol.test.ts",
    "packages/effect-acp/src/client.test.ts",
  ],
  "packages/effect-codex-app-server/src/replay.ts": [
    "apps/server/replays/Recovery.replay.test.ts",
    "apps/server/src/provider/CodexNativeSessions.test.ts",
  ],
  "packages/provider-acp/src/testing.ts": [
    adapters + "AcpAdapter.test.ts",
    adapters + "AntigravityAdapter.test.ts",
  ],
  "packages/provider-core/src/server/subagentProjection.ts": [
    orchestrationRoot + "SubagentProjection.test.ts",
  ],
  "packages/shared/src/qrCode.ts": ["apps/server/src/startupAccess.test.ts"],
  "packages/shared/src/themeColors.ts": [
    "apps/web/src/hooks/useEnvironmentTheme.test.ts",
    "packages/shared/src/vscodeThemeImport.test.ts",
  ],
  "packages/shared/src/themePalettes.ts": [
    "apps/server/src/cli/theme.test.ts",
    "apps/server/src/environmentTheme.test.ts",
  ],
  "packages/source-control-core/src/server/discovery.ts": [
    "apps/server/src/sourceControl/SourceControlDiscovery.test.ts",
  ],
  "packages/source-control-core/src/server/PullRequestProvider.ts": [
    "apps/server/src/pullRequest/PullRequestService.test.ts",
  ],
  "packages/source-control-github/src/server/GitHubRequestPolicy.ts": [
    "packages/source-control-github/src/server/GitHubPullRequestApi.test.ts",
    "packages/source-control-github/src/server/GitHubRest.test.ts",
  ],
  "packages/terminal-ghostty/src/renderer.ts": [
    "apps/web/src/terminal/ghostty/renderer.browser.test.ts",
  ],
  // Shared runtime services have many incidental test consumers. Keep the focused suites.
  "apps/server/src/config.ts": [
    "apps/server/src/cli/config.test.ts",
    "apps/server/src/serverRuntimeStartup.test.ts",
  ],
  [orchestrationRoot + "CommandReceiptStore.ts"]: [
    orchestrationRoot + "runtimeLayer.test.ts",
    "apps/server/src/mcp/OrchestratorMcpService.test.ts",
  ],
  [orchestrationRoot + "EventStore.ts"]: [
    orchestrationRoot + "ProjectionRecovery.test.ts",
    orchestrationRoot + "runtimeLayer.test.ts",
  ],
  "apps/web/src/rpc/atomRegistry.ts": [
    chatViewSuite,
    "apps/web/src/lib/attachmentUploadQueue.test.ts",
  ],
  [clientRuntime + "connection/model.ts"]: [
    clientRuntime + "rpc/session.test.ts",
    clientRuntime + "rpc/client.test.ts",
  ],
  "scripts/check-changed-imports.ts": ["scripts/check-changed.test.ts"],
  "scripts/check-changed-suites.ts": ["scripts/check-changed.test.ts"],
};

export const featureSuitePaths: ReadonlySet<string> = new Set([
  ...Object.keys(featureSuites),
  ...Object.values(featureSuites).flat(),
]);
