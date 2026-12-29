import { memo, useLayoutEffect, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";

import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import {
  createComposerImageThumbnail,
  isHeicImageFile,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  readComposerImageThumbnail,
} from "../../lib/imageCompression";

export const ComposerImageThumbnail = memo(function ComposerImageThumbnail({
  file,
  alt,
  className,
  fallback,
}: {
  file: File;
  alt: string;
  className: string;
  fallback: ReactNode;
}) {
  const [preview, setPreview] = useState(() => ({
    file,
    src: readComposerImageThumbnail(file),
  }));
  const [loadedSrc, setLoadedSrc] = useState<string | File | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | File | null>(null);
  const thumbnail = preview.file === file ? preview.src : readComposerImageThumbnail(file);
  const src =
    thumbnail ??
    (file.size <= MAX_COMPRESSIBLE_SOURCE_BYTES && !isHeicImageFile(file) ? file : null);

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- decodes the thumbnail before swapping the visible image
  useLayoutEffect(() => {
    if (readComposerImageThumbnail(file) !== undefined) return;
    let disposed = false;
    void createComposerImageThumbnail(file, { resize: readResizeImageAttachments() }).then(
      async (thumbnail) => {
        if (disposed || !thumbnail) return;
        const image = new Image();
        image.src = thumbnail;
        try {
          await image.decode();
          if (!disposed) setPreview({ file, src: thumbnail });
        } catch {
          // Keep the local preview if the thumbnail cannot be decoded.
        }
      },
    );
    return () => {
      disposed = true;
    };
  }, [file]);

  return src && failedSrc !== src ? (
    <span className="relative block size-full">
      {loadedSrc !== src && fallback}
      <img
        ref={(image) => {
          if (!image) return;
          if (typeof src !== "string") {
            const url = URL.createObjectURL(src);
            image.src = url;
            return () => URL.revokeObjectURL(url);
          }
          if (image.complete && image.naturalWidth > 0) setLoadedSrc(src);
        }}
        src={typeof src === "string" ? src : undefined}
        alt={alt}
        onLoad={() => setLoadedSrc(src)}
        onError={() => setFailedSrc(src)}
        className={cn(className, loadedSrc !== src && "invisible absolute inset-0")}
      />
    </span>
  ) : (
    fallback
  );
});
