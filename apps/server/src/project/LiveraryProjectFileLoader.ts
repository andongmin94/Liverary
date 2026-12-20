import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  LEGACY_PROJECT_FILE_NAME,
  LIVERARY_PROJECT_FILE_NAME,
  type LiveraryProjectFile,
} from "@liverary/contracts";
import {
  parseLiveraryProjectFile,
  LiveraryProjectFileFromJson,
} from "@liverary/shared/liveraryProjectFile";

const decodeLiveraryProjectFileJson = Schema.decodeEffect(LiveraryProjectFileFromJson);

export class LiveraryProjectFileLoadError extends Schema.TaggedError<
  LiveraryProjectFileLoadError,
  { readonly brand: unique symbol }
>()("LiveraryProjectFileLoadError", {
  operation: Schema.Literals(["read", "decode"]),
  workspaceRoot: Schema.String,
  filePath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to ${this.operation} project configuration at ${this.filePath}.`;
  }
}

export class LiveraryProjectFileLoader extends Context.Service<
  LiveraryProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<LiveraryProjectFile>>;
  }
>()("liverary-server/project/LiveraryProjectFileLoader") {}

const logLiveraryProjectFileLoadError = (error: LiveraryProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** Leniently parses the project file; the legacy name counts only when the canonical file is absent. */
export const readProjectFile = Effect.fn("LiveraryProjectFileLoader.readProjectFile")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  // Reading a FIFO with no writer blocks forever, so only regular files are read.
  const read = (name: string) => {
    const filePath = `${workspaceRoot}/${name}`;
    return fileSystem.stat(filePath).pipe(
      Effect.filterOrFail((info) => info.type === "File"),
      Effect.flatMap(() => fileSystem.readFileString(filePath)),
    );
  };
  const contents = yield* read(LIVERARY_PROJECT_FILE_NAME).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? read(LEGACY_PROJECT_FILE_NAME) : Effect.fail(error),
    }),
    Effect.orElseSucceed(() => null),
  );
  return contents === null ? null : parseLiveraryProjectFile(contents);
});

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: LiveraryProjectFileLoader["Service"]["load"] = Effect.fn(
    "LiveraryProjectFileLoader.load",
  )(function* (workspaceRoot) {
    let filePath = path.join(workspaceRoot, LIVERARY_PROJECT_FILE_NAME);
    const raw = yield* fileSystem.readFileString(filePath).pipe(
      Effect.catchTags({
        PlatformError: (error) => {
          if (error.reason._tag !== "NotFound") return Effect.fail(error);
          filePath = path.join(workspaceRoot, LEGACY_PROJECT_FILE_NAME);
          return fileSystem.readFileString(filePath);
        },
      }),
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : logLiveraryProjectFileLoadError(
                new LiveraryProjectFileLoadError({
                  operation: "read",
                  workspaceRoot,
                  filePath,
                  cause: error,
                }),
              ).pipe(Effect.as(Option.none<string>())),
      }),
    );
    if (Option.isNone(raw)) {
      return Option.none<LiveraryProjectFile>();
    }
    return yield* decodeLiveraryProjectFileJson(raw.value).pipe(
      Effect.asSome,
      Effect.catchTags({
        SchemaError: (error) =>
          logLiveraryProjectFileLoadError(
            new LiveraryProjectFileLoadError({
              operation: "decode",
              workspaceRoot,
              filePath,
              cause: error,
            }),
          ).pipe(Effect.as(Option.none<LiveraryProjectFile>())),
      }),
    );
  });

  return LiveraryProjectFileLoader.of({ load });
});

export const layer = Layer.effect(LiveraryProjectFileLoader, make);
