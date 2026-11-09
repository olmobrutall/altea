import { test, describe, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranslationCopy } from "../../server/TranslationCopy";

// Copying translation files back into the package each belongs to, with the package lookup replaced.

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "altea-copy-translations-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function write(path: string, content: string, mtime?: Date): string {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
    if (mtime)
        utimesSync(path, mtime, mtime);
    return path;
}

const targets = (dirs: Record<string, string>) => (_name: string, base: string): string | undefined => dirs[base];

describe("copyTranslations", () => {
    test("copies each file of a translations directory into its package's directory", () => {
        const source = join(root, "deployed", "translations");
        write(join(source, "Altea.Tour.de.xml"), "<tour-de/>");
        write(join(source, "Altea.Tour.es.xml"), "<tour-es/>");
        write(join(source, "App.de.xml"), "<app-de/>");
        const tour = join(root, "src", "altea-tour", "translations");
        const app = join(root, "src", "app", "translations");

        const copied = TranslationCopy.copyTranslations(source, { getTargetDirectory: targets({ "Altea.Tour": tour, "App": app }) });

        assert.equal(copied.length, 3);
        assert.equal(readFileSync(join(tour, "Altea.Tour.de.xml"), "utf8"), "<tour-de/>");
        assert.equal(readFileSync(join(tour, "Altea.Tour.es.xml"), "utf8"), "<tour-es/>");
        assert.equal(readFileSync(join(app, "App.de.xml"), "utf8"), "<app-de/>");
    });

    test("finds every translations directory below a deployed copy, the newest copy of a file winning", () => {
        const deployed = join(root, "deployed");
        write(join(deployed, "node_modules", "a", "translations", "Altea.Tour.de.xml"), "old", new Date(2020, 0, 1));
        write(join(deployed, "node_modules", "b", "Translations", "Altea.Tour.de.xml"), "new", new Date(2024, 0, 1));
        write(join(deployed, "translations", "App.de.xml"), "app");
        write(join(deployed, "other", "App.fr.xml"), "not in a translations directory");
        const tour = join(root, "tour");
        const app = join(root, "app");

        TranslationCopy.copyTranslations(deployed, { getTargetDirectory: targets({ "Altea.Tour": tour, "App": app }) });

        assert.equal(readFileSync(join(tour, "Altea.Tour.de.xml"), "utf8"), "new");
        assert.equal(readFileSync(join(app, "App.de.xml"), "utf8"), "app");
        assert.equal(existsSync(join(app, "App.fr.xml")), false);
    });

    test("a file no package claims is an error", () => {
        const source = join(root, "translations");
        write(join(source, "Unknown.de.xml"), "x");
        assert.throws(() => TranslationCopy.copyTranslations(source, { getTargetDirectory: targets({}) }), /Unexpected file with name Unknown\.de\.xml/);
    });

    test("an empty source copies nothing", () => {
        mkdirSync(join(root, "empty"));
        assert.deepEqual(TranslationCopy.copyTranslations(join(root, "empty"), { getTargetDirectory: targets({}) }), []);
    });
});
