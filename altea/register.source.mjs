// `node --import @altea/altea/register.source.mjs <entry>` runs the workspace from its SOURCES: see
// loader.source.mjs. The entry may be named by its source (`terminal/terminal.ts`) or by the file it is
// emitted to (`dist/terminal/terminal.js`); both are the same module.
//
// Synchronous hooks on this thread, for the reason register.mjs gives.
import { registerHooks } from "node:module";
import { load, resolve } from "./loader.source.mjs";

registerHooks({ resolve, load });
