export function createOfficePreviewWorker(): Worker {
  return new Worker(new URL("./officePreview.worker.ts", import.meta.url), { type: "module" });
}

export function createOfficeRenderWorker(
  name: "document" | "presentation" | "spreadsheet",
): Worker {
  return new Worker(new URL("./office/office.worker.ts", import.meta.url), {
    type: "module",
    name,
  });
}
