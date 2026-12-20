import { useAtomValue } from "@effect/atom-react";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { type EnvironmentId, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@liverary/contracts";
import * as Option from "effect/Option";
import { serializeComposerFileLink } from "@liverary/shared/composerTrigger";
import { type FolderDropTarget, folderDropTarget, resolveLocalFilePath } from "./folderDrop";
import { type RefObject, useState } from "react";
import { useGT } from "gt-react";
import { pendingDraftWork } from "./pendingDraftWork";
import { toastManager } from "../ui/toast";
import { useStableCallback } from "../../hooks/useStableCallback";
import { hostEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { readPreparedConnection, usePreparedConnection } from "../../state/session";
import type { ChatComposerHandle } from "../../composerHandleContext";

export const resolveBackendPath = async (
  path: string,
  target: FolderDropTarget,
): Promise<string | null> => {
  if (typeof target === "string") return path;
  const converted = await window.desktopBridge
    ?.toLocalBackendPath(target.wslBackendId, path)
    .catch(() => null);
  return typeof converted === "string" && converted.length > 0 ? converted : null;
};

export function useComposerFolders({
  freezesEditor,
  gitCwd,
  environmentId,
  primaryEnvironmentId,
  attachmentTargetKeyRef,
  composerMountedRef,
  insertTextAtEnd,
  focusComposer,
}: {
  readonly freezesEditor: boolean;
  readonly gitCwd: string | null;
  readonly environmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly attachmentTargetKeyRef: RefObject<string>;
  readonly composerMountedRef: RefObject<boolean>;
  readonly insertTextAtEnd: ChatComposerHandle["insertTextAtEnd"];
  readonly focusComposer: () => void;
}) {
  const gt = useGT();
  // The desktop setting requires synchronous IPC and changes only on restart.
  const [localEnvironmentDisabled] = useState(isLocalEnvironmentDisabled);
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const location = {
    localEnvironmentDisabled,
    environmentId,
    primaryEnvironmentId,
    hostEnvironmentId,
    isDesktopRenderer: window.desktopBridge !== undefined,
  };
  const resolveFolderTarget = (trustSavedLoopback = true) =>
    folderDropTarget({
      trustSavedLoopback,
      ...location,
      connection: readPreparedConnection(environmentId),
      primaryRunsInWsl:
        environmentId === primaryEnvironmentId &&
        window.desktopBridge
          ?.getLocalEnvironmentBootstraps()
          .some(
            (bootstrap) =>
              bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID &&
              typeof bootstrap.runningDistro === "string",
          ) === true,
    });

  const insertComposerFolders = async (
    folders: readonly { readonly name: string; readonly path: string | null }[],
    target: FolderDropTarget,
    draftKey: string,
  ) => {
    let insertedCount = 0;
    for (const folder of folders) {
      const path = folder.path === null ? null : await resolveBackendPath(folder.path, target);
      // ChatView is reused across threads, so a slow conversion must not land in the next draft.
      if (!composerMountedRef.current || attachmentTargetKeyRef.current !== draftKey) return false;
      if (path === null) {
        toastManager.add({
          type: "error",
          title: gt`Couldn't get the path of "${{ name: folder.name }}"`,
          description: gt`Type the folder path with @ instead.`,
        });
        continue;
      }
      const inserted = insertTextAtEnd(`${serializeComposerFileLink(path)} `, {
        ensureLeadingBoundary: true,
        reservedDraftKey: draftKey,
      });
      if (!inserted) {
        toastManager.add({
          type: "error",
          title: gt`Unable to add folder`,
          description: gt`The composer is busy; try again once it is ready.`,
        });
        break;
      }
      insertedCount += 1;
    }
    // An insert focuses the editor next frame; focusing now would write the old prompt back.
    if (insertedCount === 0) focusComposer();
    return insertedCount === folders.length;
  };

  const addFolderPaths = useStableCallback(
    (
      folders: readonly { readonly name: string; readonly path: string | null }[],
      target: FolderDropTarget,
      draftKey: string,
    ) => {
      if (freezesEditor || attachmentTargetKeyRef.current !== draftKey) return;
      // Hold send until every conversion lands, or the folder misses the message.
      void pendingDraftWork.stageAttachment(draftKey, () =>
        insertComposerFolders(folders, target, draftKey).catch(() => false),
      );
    },
  );

  const addComposerFolders = (folders: File[]) => {
    if (freezesEditor) return;
    const target = resolveFolderTarget();
    if (target === "remote") {
      toastManager.add({
        type: "error",
        title: gt`Folders can only be referenced on a server running on this computer`,
      });
      return;
    }
    const getPathForFile = window.desktopBridge?.getPathForFile;
    addFolderPaths(
      folders.map((folder) => ({
        name: folder.name,
        path: resolveLocalFilePath(folder, getPathForFile),
      })),
      target,
      attachmentTargetKeyRef.current,
    );
  };
  const addComposerFoldersStable = useStableCallback(addComposerFolders);

  const preparedConnection = usePreparedConnection(environmentId);
  const pickFolder = window.desktopBridge?.pickFolder;
  // The picker returns a path on this computer, so it is offered under the same rule as dropped
  // folders. It refuses to open while the local environment is off, even for a loopback server.
  const canPickLocalFolder =
    pickFolder !== undefined &&
    !localEnvironmentDisabled &&
    folderDropTarget({
      ...location,
      connection: Option.getOrNull(preparedConnection),
      // Only "remote" or not matters here; WSL conversion is decided when a folder is picked.
      primaryRunsInWsl: false,
    }) !== "remote";
  const pickComposerFolder = async () => {
    const target = resolveFolderTarget();
    if (!pickFolder || localEnvironmentDisabled || target === "remote") return;
    const draftKey = attachmentTargetKeyRef.current;
    // gitCwd is a path on the backend; it only names a folder here when no WSL conversion applies.
    const initialPath = target === "local" ? gitCwd : null;
    const path = await pickFolder(initialPath ? { initialPath } : undefined).catch(() => {
      toastManager.add({ type: "error", title: gt`Couldn't open the folder picker` });
      return null;
    });
    if (path === null) return;
    addFolderPaths([{ name: path, path }], target, draftKey);
  };
  const pickComposerFolderStable = useStableCallback(pickComposerFolder);
  return {
    resolveFolderTarget,
    addComposerFolders: addComposerFoldersStable,
    pickComposerFolder: canPickLocalFolder ? pickComposerFolderStable : undefined,
  };
}
