import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import type * as FileSystem from "effect/FileSystem";
import * as Semaphore from "effect/Semaphore";

export const REVIEW_FILE_FINGERPRINT_MAX_BYTES = 128 * 1024;
const REVIEW_FILE_FINGERPRINT_TOTAL_BYTES = 1024 * 1024;
const REVIEW_FILE_FINGERPRINT_READ_CHUNK_BYTES = 32 * 1024;

type HashedContent = { readonly hash: string; readonly bytes: Uint8Array };
type HashRead = {
  readonly read: Effect.Effect<HashedContent | null>;
  readonly release?: () => void;
};

// Both comparison sources and the post-patch check draw from one request's byte budget.
export function makeReviewFileHashes(
  fileSystem: FileSystem.FileSystem,
  digest: Digest.Digest["Service"],
  groupSize: number,
) {
  let unreservedHashBytes = Math.max(
    REVIEW_FILE_FINGERPRINT_TOTAL_BYTES,
    groupSize * 2 * REVIEW_FILE_FINGERPRINT_MAX_BYTES,
  );
  // Serialize reads that grow beyond their stat reservation so concurrent growing files
  // cannot starve each other or overshoot the shared budget.
  const growthSemaphore = Semaphore.makeUnsafe(1);
  const workingTreeHashCache = new Map<string, Deferred.Deferred<HashedContent | null>>();
  const symlinkTargetHashCache = new Map<string, Deferred.Deferred<HashedContent | null>>();

  const hashContent = <E>(
    deferred: Deferred.Deferred<HashedContent | null>,
    read: Effect.Effect<Uint8Array | null, E>,
  ) =>
    read.pipe(
      Effect.flatMap((bytes) =>
        bytes === null
          ? Effect.succeed(null)
          : digest
              .digest(Digest.sha256, bytes)
              .pipe(Effect.map((hash) => ({ hash: Hex.encode(hash).slice(0, 16), bytes }))),
      ),
      Effect.orElseSucceed(() => null),
      Effect.tap((hashed) => Deferred.succeed(deferred, hashed)),
      Effect.ensuring(Deferred.succeed(deferred, null)),
    );

  const readLink = (fullPath: string) => {
    const cached = symlinkTargetHashCache.get(fullPath);
    if (cached !== undefined) return Deferred.await(cached);
    const deferred = Deferred.makeUnsafe<HashedContent | null>();
    symlinkTargetHashCache.set(fullPath, deferred);
    return hashContent(
      deferred,
      fileSystem.readLink(fullPath).pipe(Effect.map((target) => new TextEncoder().encode(target))),
    );
  };

  const releaseUnusedBudget = (reservation: { remaining: number }) => {
    unreservedHashBytes += reservation.remaining;
    reservation.remaining = 0;
  };

  // Per-file helper covered by the enclosing GitVcsDriver.getReviewDiffPreview.fingerprints span.
  const readBoundedFile = Effect.fnUntraced(function* (
    fullPath: string,
    reservation: { remaining: number },
  ) {
    const reserveUnreserved = (requested: number): number => {
      const granted = Math.min(requested, unreservedHashBytes);
      unreservedHashBytes -= granted;
      reservation.remaining += granted;
      return granted;
    };
    const refundOwned = (bytes: number) => {
      const released = Math.min(bytes, reservation.remaining);
      if (released > 0) {
        reservation.remaining -= released;
        unreservedHashBytes += released;
      }
    };
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(fullPath, { flag: "r" });
        const chunks: Array<Uint8Array> = [];
        let totalRead = 0;
        let reachedEof = false;

        while (reservation.remaining > 0) {
          const readSize = Math.min(
            reservation.remaining,
            REVIEW_FILE_FINGERPRINT_READ_CHUNK_BYTES,
          );
          const chunk = new Uint8Array(readSize);
          const bytesRead = yield* file.read(chunk);
          if (bytesRead === 0) {
            reachedEof = true;
            releaseUnusedBudget(reservation);
            break;
          }
          reservation.remaining -= bytesRead;
          chunks.push(bytesRead === readSize ? chunk : chunk.subarray(0, bytesRead));
          totalRead += bytesRead;
        }

        if (!reachedEof) {
          const probe = new Uint8Array(1);
          if (totalRead >= REVIEW_FILE_FINGERPRINT_MAX_BYTES) {
            const probeRead = yield* file.read(probe);
            if (probeRead > 0) {
              const charged = reserveUnreserved(probeRead);
              reservation.remaining -= Math.min(reservation.remaining, charged);
              return null;
            }
          } else {
            const probeReserved = reserveUnreserved(1);
            const probeRead = yield* file.read(probe);
            if (probeRead === 0) {
              refundOwned(probeReserved);
            } else {
              // Charge only what this probe reserved so overflow checks cannot steal from peers.
              reservation.remaining -= Math.min(reservation.remaining, probeRead);
              const grewWithinBudget = yield* growthSemaphore.withPermits(1)(
                Effect.gen(function* () {
                  if (probeReserved < probeRead) {
                    const deficit = probeRead - probeReserved;
                    const deferredReserved = reserveUnreserved(deficit);
                    if (deferredReserved < deficit) {
                      refundOwned(deferredReserved);
                      return false;
                    }
                    reservation.remaining -= deferredReserved;
                  }
                  chunks.push(probe.subarray(0, probeRead));
                  totalRead += probeRead;

                  let growthEof = false;
                  while (totalRead < REVIEW_FILE_FINGERPRINT_MAX_BYTES) {
                    const readSize = reserveUnreserved(
                      Math.min(
                        REVIEW_FILE_FINGERPRINT_MAX_BYTES - totalRead,
                        REVIEW_FILE_FINGERPRINT_READ_CHUNK_BYTES,
                      ),
                    );
                    if (readSize === 0) break;
                    const chunk = new Uint8Array(readSize);
                    const bytesRead = yield* file.read(chunk);
                    reservation.remaining -= bytesRead;
                    refundOwned(readSize - bytesRead);
                    if (bytesRead === 0) {
                      growthEof = true;
                      break;
                    }
                    chunks.push(bytesRead === readSize ? chunk : chunk.subarray(0, bytesRead));
                    totalRead += bytesRead;
                  }
                  if (growthEof) return true;
                  const overflowReserved = reserveUnreserved(1);
                  const overflowProbe = new Uint8Array(1);
                  const extra = yield* file.read(overflowProbe);
                  if (extra > 0) {
                    reservation.remaining -= Math.min(reservation.remaining, extra);
                    return false;
                  }
                  refundOwned(overflowReserved);
                  return true;
                }),
              );
              if (!grewWithinBudget) return null;
            }
          }
        }

        if (totalRead === 0) return new Uint8Array(0);
        const [onlyChunk] = chunks;
        if (chunks.length === 1 && onlyChunk !== undefined) return onlyChunk;
        const combined = new Uint8Array(totalRead);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return combined;
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => releaseUnusedBudget(reservation))));
  });

  const reserve = (fullPath: string, info: FileSystem.File.Info): HashRead | null => {
    // Another source can reserve this path between the parallel stat and allocation.
    const cached = workingTreeHashCache.get(fullPath);
    if (cached !== undefined) return { read: Deferred.await(cached) };
    const size = Number(info.size);
    if (
      info.type !== "File" ||
      size < 0 ||
      size > REVIEW_FILE_FINGERPRINT_MAX_BYTES ||
      size > unreservedHashBytes
    )
      return null;
    unreservedHashBytes -= size;
    const reservation = { remaining: size };
    const deferred = Deferred.makeUnsafe<HashedContent | null>();
    workingTreeHashCache.set(fullPath, deferred);
    return {
      read: hashContent(deferred, readBoundedFile(fullPath, reservation)),
      // An interrupted batch can leave planned reads that never started.
      release: () => {
        releaseUnusedBudget(reservation);
        Deferred.doneUnsafe(deferred, Effect.succeed(null));
      },
    };
  };

  // Stat in parallel, then reserve in file order once Git attributes establish eligibility.
  const prepareFile = Effect.fnUntraced(function* (fullPath: string) {
    const cached = workingTreeHashCache.get(fullPath);
    if (cached !== undefined) return (): HashRead => ({ read: Deferred.await(cached) });
    const info = yield* fileSystem.stat(fullPath).pipe(Effect.orElseSucceed(() => null));
    return info === null ? null : () => reserve(fullPath, info);
  });

  return {
    prepareFile,
    readLink,
    clear: () => {
      workingTreeHashCache.clear();
      symlinkTargetHashCache.clear();
    },
  };
}
