// oxlint-disable effecttsgo/node-builtin-import -- The migration keeps existing directory aliases and SQLite ownership handles intact.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@liverary/shared/HostProcess";
import { migrateDirectoryWithLegacyAlias } from "@liverary/shared/liveraryMigration";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "./processRunner.ts";
import { acquireServerOwnership } from "./serverOwnership.ts";

const isStateDirectoryMigration = (legacy: string, canonical: string) =>
  NodePath.basename(legacy) === "userdata" &&
  NodePath.basename(canonical) === "data" &&
  NodePath.dirname(legacy) === NodePath.dirname(canonical);

export class ServerHomeMigrationError extends Schema.TaggedError<ServerHomeMigrationError>()(
  "ServerHomeMigrationError",
  {
    legacyDirectory: Schema.String,
    canonicalDirectory: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const detail =
      typeof this.cause === "object" &&
      this.cause !== null &&
      "message" in this.cause &&
      typeof this.cause.message === "string"
        ? this.cause.message
        : "Check directory access and the migration error details.";
    return `Could not migrate Liverary data from ${this.legacyDirectory} to ${this.canonicalDirectory}. ${detail} If another Liverary is still running, stop its server before retrying.`;
  }
}

export class ServerHomeMigrationArgumentsError extends Schema.TaggedError<ServerHomeMigrationArgumentsError>()(
  "ServerHomeMigrationArgumentsError",
  {},
) {
  override get message(): string {
    return "__migrate-home only accepts a Liverary userdata to data rename.";
  }
}

export const migrateServerHome = Effect.fn("migrateServerHome")(
  function* (legacyDirectory: string, canonicalDirectory: string) {
    const platform = yield* HostProcess.Platform;
    const needsOwnershipCheck = yield* Effect.try({
      try: () => {
        return (
          NodeFS.lstatSync(legacyDirectory, { throwIfNoEntry: false })?.isDirectory() &&
          !NodeFS.lstatSync(canonicalDirectory, { throwIfNoEntry: false })
        );
      },
      catch: (cause) =>
        new ServerHomeMigrationError({ legacyDirectory, canonicalDirectory, cause }),
    });
    if (needsOwnershipCheck) {
      // Windows cannot rename the home while SQLite's ownership handles remain open.
      yield* Effect.scoped(
        acquireServerOwnership(NodePath.join(legacyDirectory, "server-runtime.json")),
      );
    }
    yield* Effect.try({
      try: () => migrateDirectoryWithLegacyAlias(legacyDirectory, canonicalDirectory, platform),
      catch: (cause) =>
        new ServerHomeMigrationError({ legacyDirectory, canonicalDirectory, cause }),
    });
  },
  Effect.scoped,
  (effect, legacyDirectory, canonicalDirectory) =>
    effect.pipe(
      Effect.mapError((cause) =>
        cause._tag === "ServerHomeMigrationError"
          ? cause
          : new ServerHomeMigrationError({ legacyDirectory, canonicalDirectory, cause }),
      ),
    ),
);

export const migrateImplicitServerHome = Effect.fn("migrateImplicitServerHome")(function* (
  legacyDirectory: string,
  canonicalDirectory: string,
) {
  yield* migrateServerHome(legacyDirectory, canonicalDirectory).pipe(
    Effect.provide(Layer.mergeAll(ProcessRunner.layer, NodeCrypto.layer)),
  );
});

export async function runMigrateHomeCli(args: ReadonlyArray<string>): Promise<void> {
  const program = Effect.gen(function* () {
    const [legacyDirectory, canonicalDirectory] = args;
    const legacy = legacyDirectory === undefined ? "" : NodePath.resolve(legacyDirectory);
    const canonical = canonicalDirectory === undefined ? "" : NodePath.resolve(canonicalDirectory);
    if (
      args.length !== 2 ||
      !NodePath.isAbsolute(legacyDirectory ?? "") ||
      !NodePath.isAbsolute(canonicalDirectory ?? "") ||
      !isStateDirectoryMigration(legacy, canonical)
    ) {
      return yield* new ServerHomeMigrationArgumentsError({});
    }
    yield* migrateImplicitServerHome(legacy, canonical);
  }).pipe(Effect.provide(NodeServices.layer));
  const result = await Effect.runPromiseExit(program);
  if (Exit.isFailure(result)) {
    const failure = Cause.squash(result.cause);
    process.stderr.write(`${failure instanceof Error ? failure.message : String(failure)}\n`);
    process.exitCode = 1;
  }
}
