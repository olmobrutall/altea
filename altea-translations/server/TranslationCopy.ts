import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { SafeConsole, Color } from "@altea/altea/server/safeConsole";
import { fileBaseOf, localizablePackages, translationsDirOf } from "./LocalizedPackage";

/**
 * Signum's `TranslationLogic.CopyTranslations`: bring translation files edited somewhere else — the
 * `translations/` directories of a deployed copy of the application, where the translation pages wrote
 * them — back into this source tree, each into the `translations/` directory of the package it belongs to.
 *
 * A file is matched to its package by its name's base (`Altea.Tour` in `Altea.Tour.de.xml`), as Signum
 * matches it to an assembly. A file no package claims is an error, as in Signum.
 */
export namespace TranslationCopy {

    export interface CopyOptions {
        /** Signum's `GetTargetDirectory`: the directory a file goes to; default the package whose files share its base. */
        getTargetDirectory?: (fileName: string, fileBase: string) => string | undefined;
    }

    export interface CopiedFile {
        source: string;
        target: string;
    }

    const fileName = /^(?<base>.+)\.(?<culture>[A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)\.xml$/;

    /**
     * Copies every translation file under `sourceDir`: the directory itself when it holds `*.xml` files,
     * otherwise every directory named `translations` below it. When the same file name turns up twice, the
     * most recently written one wins.
     */
    export function copyTranslations(sourceDir: string, options: CopyOptions = {}): CopiedFile[] {
        const root = resolve(sourceDir);
        if (!existsSync(root))
            throw new Error(`No such directory: ${root}`);

        const files = findTranslationFiles(root);
        if (files.size === 0) {
            SafeConsole.writeLineColor(Color.red, "No translation files found in: " + root);
            return [];
        }

        const getTargetDirectory = options.getTargetDirectory ?? defaultTargetDirectory();
        const copied: CopiedFile[] = [];
        for (const source of [...files.values()].sort()) {
            const name = basename(source);
            const base = fileName.exec(name)!.groups!["base"]!;
            const targetDirectory = getTargetDirectory(name, base);
            if (targetDirectory == undefined)
                throw new Error("Unexpected file with name " + name);

            mkdirSync(targetDirectory, { recursive: true });
            const target = join(targetDirectory, name);
            if (resolve(target) !== resolve(source))
                copyFileSync(source, target);
            SafeConsole.writeLine(target);
            copied.push({ source, target });
        }
        return copied;
    }

    /** `copy-translations <sourceDir>` for an application's terminal. */
    export function runCommand(args: string[], options: CopyOptions = {}): void {
        const positional = args.filter(a => !a.startsWith("--"));
        if (positional.length !== 1) {
            SafeConsole.writeLine("Usage: <cmd> <sourceDir>   — the translations of a deployed copy, or one translations/ directory");
            return;
        }
        copyTranslations(positional[0]!, options);
    }

    function findTranslationFiles(root: string): Map<string, string> {
        const result = new Map<string, string>();
        const add = (dir: string): void => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                if (!entry.isFile() || !fileName.test(entry.name))
                    continue;
                const path = join(dir, entry.name);
                const previous = result.get(entry.name);
                if (previous == undefined || statSync(path).mtimeMs > statSync(previous).mtimeMs)
                    result.set(entry.name, path);
            }
        };

        const hasXml = readdirSync(root, { withFileTypes: true }).some(e => e.isFile() && fileName.test(e.name));
        if (hasXml) {
            add(root);
            return result;
        }

        const walk = (dir: string): void => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                if (!entry.isDirectory() || entry.name === ".git")
                    continue;
                const path = join(dir, entry.name);
                if (entry.name.toLowerCase() === "translations")
                    add(path);
                else
                    walk(path);
            }
        };
        walk(root);
        return result;
    }

    function defaultTargetDirectory(): (fileName: string, fileBase: string) => string | undefined {
        const byBase = new Map<string, string>();
        for (const pkg of localizablePackages()) {
            const dir = translationsDirOf(pkg);
            if (dir != undefined)
                byBase.set(fileBaseOf(pkg).toLowerCase(), dir);
        }
        return (_fileName, fileBase) => byBase.get(fileBase.toLowerCase());
    }
}
