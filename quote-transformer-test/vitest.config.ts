import { alteaVitestConfig } from "@altea/altea/vitest.shared.mjs";

// `compiled: false` — the ONE package where it is. These suites INVOKE the quote-transformer
// programmatically (they are its tests); they are not subject to it, so there is nothing to stamp:
// vite transforms this TypeScript itself.
export default alteaVitestConfig(import.meta.url, { testDir: "src", compiled: false });
