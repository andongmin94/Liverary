// Source-only ACP recordings for development and repeatable client measurements.
export const SCENARIOS = [
  { id: "showcase", name: "Showcase", file: "./dev-replay/showcase_transcript.ndjson" },
  {
    id: "todo-list",
    name: "Plan and reads",
    file: "./dev-replay/todo_list_transcript.ndjson",
  },
  {
    id: "approval",
    name: "Write approval",
    file: "./dev-replay/approval_transcript.ndjson",
  },
  {
    id: "question",
    name: "Question",
    file: "./dev-replay/question_transcript.ndjson",
  },
  {
    id: "multi-turn",
    name: "Multi turn",
    file: "./dev-replay/multi_turn_transcript.ndjson",
  },
  {
    id: "command-output",
    name: "Command output",
    file: "./dev-replay/command_output_transcript.ndjson",
  },
  // scripts/metrics/web/client-metrics.ts: a heavy timeline that seeds fast, and a turn that streams for minutes.
  { id: "bench-heavy", name: "Heavy turn", file: "./dev-replay/bench_heavy_transcript.ndjson" },
  { id: "bench-stream", name: "Long stream", file: "./dev-replay/bench_stream_transcript.ndjson" },
] as const;
