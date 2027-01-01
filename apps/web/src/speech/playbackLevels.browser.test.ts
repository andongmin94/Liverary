import { READ_ALOUD_LEVEL_INTERVAL_MS } from "@liverary/shared/read-aloud";
import { expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../../test/render";
import { playbackLevels } from "./playbackLevels";

it("reuses the captured audio stream and releases its tracks and timer on stop", async () => {
  const context = new AudioContext();
  const { stream } = context.createMediaStreamDestination();
  using _timers = fakeTimers();
  const captureStream = vi.fn(() => stream);
  const audio = Object.assign(new Audio(), { captureStream });
  using _paused = vi.spyOn(audio, "paused", "get").mockReturnValue(false);
  const level = vi.fn();
  const stop = playbackLevels(audio, level);
  try {
    vi.advanceTimersByTime(READ_ALOUD_LEVEL_INTERVAL_MS * 2);
    expect(captureStream).toHaveBeenCalledTimes(1);
    expect(level).toHaveBeenCalledTimes(2);
    stop();
    expect(stream.getAudioTracks()[0]?.readyState).toBe("ended");
    vi.advanceTimersByTime(READ_ALOUD_LEVEL_INTERVAL_MS);
    expect(level).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    await context.close();
  }
});
