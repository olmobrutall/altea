import { generateTranslationsEnvironment } from "./setup";

// One-shot: generate the test database (schema DDL + the row fixture). Run via the `gen:postgres` /
// `gen:sqlserver` scripts. NOT a `*.test.ts`, so the normal test glob skips it.
generateTranslationsEnvironment()
    .then(() => { console.log("[OK] altea-translations test environment generated"); process.exit(0); })
    .catch(err => { console.error(`[FAILED] ${err?.stack ?? err}`); process.exit(1); });
