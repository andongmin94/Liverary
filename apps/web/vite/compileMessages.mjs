import { vite as gtCompiler } from "@generaltranslation/compiler";
import { Tinypool } from "tinypool";

// GT reads the same app config from the build's working directory in each worker.
const compiler = gtCompiler();
compiler.configResolved({ command: "build", build: Tinypool.workerData });
export default function compileMessages({ code, id }) {
  return compiler.transform.handler(code, id);
}
