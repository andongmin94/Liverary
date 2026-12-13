// Each preview owns its worker. A shared entry lets the bundler emit common font
// and RPC code once, while the first call loads only that file's renderer.
import type { SheetMethods } from "./sheet-protocol";
import type { SlideMethods } from "./slide-protocol";
import type { WordMethods } from "./word-protocol";
import { serveWorker } from "./worker-rpc";

switch (self.name) {
  case "document":
    serveWorker<WordMethods>(() => import("./document.worker"));
    break;
  case "spreadsheet":
    serveWorker<SheetMethods>(() => import("./spreadsheet.worker"));
    break;
  case "presentation":
    serveWorker<SlideMethods>(() => import("./presentation.worker"));
    break;
  default:
    throw new Error("Unknown office renderer");
}
