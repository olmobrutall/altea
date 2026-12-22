// `node --import @altea/altea/register.source.mjs <entry>` runs the workspace from its SOURCES: see
// loader.source.mjs. The entry may be named by its source (`terminal/terminal.ts`) or by the file it is
// emitted to (`dist/terminal/terminal.js`); both are the same module.
//
// `registerHooks` runs the hooks SYNCHRONOUSLY on this thread. The off-thread `module.register` turns every
// module resolution into a cross-thread round trip, about a second for a host that resolves 7.8k specifiers.
import { registerHooks } from "node:module";
import { load, resolve } from "./loader.source.mjs";

registerHooks({ resolve, load });
