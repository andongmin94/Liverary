import { fromYaml } from "@liverary/shared/schemaYaml";
import * as Schema from "effect/Schema";

const releaseWorkflow = ".github/workflows/release.yml";
const desktopBuildScript = /^apps\/desktop\/scripts\/build-[^/]+\.[cm]?[jt]s$/;

function isNativeBuildInput(path: string) {
  return (
    path.startsWith("native/") ||
    desktopBuildScript.test(path) ||
    path === ".cargo/config.toml" ||
    path === "apps/web/scripts/build-libghostty-wasm.sh" ||
    /^scripts\/(?:build-(?:desktop-artifact|cli-archive)|lib\/build-target-arch)\.ts$/.test(path) ||
    /^\.github\/(?:workflows\/(?:ci|release|release-desktop)\.yml|actions\/setup-[^/]+\/action\.yml)$/.test(
      path,
    )
  );
}

const readWorkflow = Schema.decodeUnknownSync(
  fromYaml(Schema.Struct({ jobs: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) })),
);
const isDesktopJob = Schema.is(
  Schema.Struct({
    uses: Schema.Literal("./.github/workflows/release-desktop.yml"),
    with: Schema.Struct({
      platform: Schema.String,
      runner: Schema.String,
      arch: Schema.optional(Schema.String),
      verify_runner: Schema.optional(Schema.String),
      launch_check: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
    }),
  }),
);

function releaseJobs(workflow: string) {
  if (!workflow.trim()) return [];
  return Object.values(readWorkflow(workflow).jobs ?? {})
    .filter(isDesktopJob)
    .map(({ with: inputs }) => ({
      platform: inputs.platform,
      arch: inputs.arch,
      runner: inputs.runner,
      verify: inputs.verify_runner || inputs.runner,
      launch: inputs.launch_check === true || inputs.launch_check === "true",
    }));
}

function runnerSummary(jobs: ReturnType<typeof releaseJobs>) {
  if (!jobs.length) return ["Inspect " + releaseWorkflow + " for build and verification runners."];
  return jobs.map((job) =>
    [job.platform, job.arch, "build " + job.runner, "verify " + job.verify]
      .filter(Boolean)
      .join(" / "),
  );
}

function macRequirements(source: string) {
  const targets = [
    ...new Set(
      Array.from(
        source.matchAll(
          /["']-target["']\s*,\s*["'`][^"'`\n]*?-apple-macos(?:x)?(\d+(?:\.\d+)*)["'`]/g,
        ),
        (match) => match[1]!,
      ),
    ),
  ];
  const xcode = source.match(/\bXcode \d+(?:\.\d+)*(?: or later)?\b/)?.[0];
  const summary = [...targets.map((v) => "macOS " + v), xcode].filter(Boolean).join(", ");
  return { targets, summary };
}

export function auditNativeBuild(
  changedPaths: readonly string[],
  candidatePaths: Iterable<string>,
  readCandidate: (path: string) => string,
  readUpstream: (path: string) => string,
) {
  const changed = [...new Set(changedPaths.filter(isNativeBuildInput))].sort();
  const required: string[] = [];
  const macTargets: string[] = [];
  if (!changed.length)
    return { changed, upstreamRunners: [], forkRunners: [], macTargets, required };

  const forkJobs = releaseJobs(readCandidate(releaseWorkflow));
  const upstreamRunners = runnerSummary(releaseJobs(readUpstream(releaseWorkflow)));
  for (const path of new Set([...candidatePaths, ...changed])) {
    if (!desktopBuildScript.test(path)) continue;
    const upstream = macRequirements(readUpstream(path));
    const fork = macRequirements(readCandidate(path));
    if (!upstream.summary && !fork.summary) continue;
    macTargets.push(
      path +
        " — upstream: " +
        (upstream.summary || "unspecified") +
        ", fork: " +
        (fork.summary || "unspecified"),
    );
    for (const job of forkJobs) {
      if (job.platform !== "mac" || !job.launch) continue;
      // A numbered runner identifies its OS major, not its installed SDK or minor OS version.
      const os = /^macos-(\d+)(?:-(?:large|xlarge|intel))?$/.exec(job.verify)?.[1];
      if (os && fork.targets.length && fork.targets.every((v) => parseInt(v, 10) > Number(os))) {
        required.push(
          path +
            " targets macOS " +
            fork.targets.join(", ") +
            " above verification runner " +
            job.verify,
        );
      }
    }
  }
  return { changed, upstreamRunners, forkRunners: runnerSummary(forkJobs), macTargets, required };
}
