import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Tar from "tar";

import * as HandoffScratch from "./HandoffScratch.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-handoff-scratch-" });
  const destination = path.join(root, "destination");
  yield* fs.makeDirectory(destination);
  return { fs, path, root, destination, bundle: path.join(root, "bundle.tar") };
});

const longName = `${"가".repeat(60)}.txt`;

it.live("moves a folder with its empty, long and non-Latin names", () =>
  Effect.gen(function* () {
    const { fs, path, root, destination } = yield* fixture;
    const folder = path.join(root, "source");
    yield* fs.makeDirectory(path.join(folder, "폴더", "empty"), { recursive: true });
    yield* fs.writeFileString(path.join(folder, "@note.txt"), "note");
    yield* fs.writeFileString(path.join(folder, "폴더", longName), "x".repeat(300_000));
    const { bundlePath } = yield* HandoffScratch.pack(root, folder, root);

    yield* HandoffScratch.unpack(bundlePath, destination);

    const names = yield* fs.readDirectory(destination, { recursive: true });
    expect(names.map((name) => name.replaceAll("\\", "/")).toSorted()).toEqual(
      ["@note.txt", "폴더", "폴더/empty", `폴더/${longName}`].toSorted(),
    );
    expect(yield* fs.readFileString(path.join(destination, "@note.txt"))).toBe("note");
    expect((yield* fs.readFileString(path.join(destination, "폴더", longName))).length).toBe(
      300_000,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const file = (name: string) =>
  new Tar.WriteEntry({ path: name, type: "File", mode: 0o644 }, new TextEncoder().encode("bad"));
const root = new Tar.WriteEntry({ path: "./", type: "Directory", mode: 0o755 });

it.live.each([
  {
    name: "a link",
    entries: [new Tar.WriteEntry({ path: "./link", type: "SymbolicLink", linkpath: "../outside" })],
  },
  { name: "a parent path", entries: [file("./../outside.txt")] },
  { name: "a Git folder", entries: [file("./.git/config")] },
  { name: "a repeated name", entries: [file("./same.txt"), file("./same.txt")] },
  { name: "a cut-off file", entries: [file("./cut.txt")], bytes: 1_100 },
  { name: "compression", entries: [file("./packed.txt")], gzip: true },
])("refuses an archive with $name", ({ entries, bytes, gzip }) =>
  Effect.gen(function* () {
    const { fs, destination, root: parent, path, bundle } = yield* fixture;
    const archive = yield* Effect.promise(() =>
      new Response(
        Tar.create({ gzip: gzip ?? false, preservePaths: true }, [root, ...entries]),
      ).bytes(),
    );
    yield* fs.writeFile(bundle, archive.subarray(0, bytes));
    const error = yield* HandoffScratch.unpack(bundle, destination).pipe(Effect.flip);
    expect(error.message).toBe("The No project folder could not be unpacked safely.");
    expect(yield* fs.exists(path.join(parent, "outside.txt"))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
