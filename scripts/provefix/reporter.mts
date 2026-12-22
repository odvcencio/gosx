// The node --test reporter provefix uses: one JSON line for each finished test,
// with the file it came from. It has no type annotations, so that any supported
// Node can run a copy of it.
import { inspect } from "node:util";

export default async function* report(source) {
  for await (const { type, data } of source) {
    if (type === "test:stderr" || type === "test:stdout") {
      yield JSON.stringify({ kind: "output", file: data.file, text: data.message }) + "\n";
    } else if (type === "test:pass" || type === "test:fail") {
      const error = data.details?.error;
      const cause = error?.cause;
      yield JSON.stringify({
        kind: data.skip !== undefined || data.todo !== undefined ? "skip" : type.slice(5),
        file: data.file,
        name: data.name,
        nesting: data.nesting,
        text: type === "test:fail" ? cause?.stack ?? (typeof cause === "string" ? cause : inspect(cause ?? error)) : "",
      }) + "\n";
    }
  }
}
