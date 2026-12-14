import "@altea/altea/server"; // installs Entity.save()/delete()
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // FluentInclude.withQuery
import type { SchemaBuilder } from "@altea/altea/server/schema";
import { SymbolLogic } from "@altea/altea/server/symbolLogic";
import { declaredSymbolsForType } from "@altea/altea/data/reflection";
import { FileTypeSymbol } from "../data/Files";
import type { IFileTypeAlgorithm } from "./FileTypeAlgorithm";
import { ReflectionServer } from "@altea/altea/server/reflectionServer";

// Port of Signum.Files' FileTypeLogic.cs — see port/Files.md.
//
// The registry mapping each FileTypeSymbol to the ALGORITHM that stores its files, plus the symbol table.
//
// The table is seeded from the REGISTERED file types, NOT from the declared ones: a file type IS its
// algorithm, and one with no store to write to is not a type this application has. The difference shows,
// because merely IMPORTING a module's data layer declares its file types — so an app that never STARTS
// that module got rows for them. The thunk is evaluated LATE (when the table is seeded), so registration
// order does not matter, which is what the declared-symbol default was reaching for.

const fileTypes = new Map<string /*symbol key*/, IFileTypeAlgorithm>();
const symbols = new Map<string /*symbol key*/, FileTypeSymbol>();

export namespace FileTypeLogic {

    export function start(sb: SchemaBuilder): void {
        if (sb.alreadyDefined(start))
            return;

        SymbolLogic.start(sb, FileTypeSymbol,
            () => (declaredSymbolsForType(FileTypeSymbol) as FileTypeSymbol[]).filter(s => fileTypes.has(s.key)));
        sb.include(FileTypeSymbol).withQuery();

        // Each registered store's limits, on its symbol's entry in the metadata blob — what the file lines
        // enforce for a field whose `@defaultFileType` names that type (Signum's defaultFileTypeInfo).
        ReflectionServer.metadataExtensions.push((_types, typeOf) => {
            for (const [key, algorithm] of fileTypes) {
                const dot = key.lastIndexOf(".");
                const container = typeOf(key.slice(0, dot), "Container");
                const member = key.slice(dot + 1);
                (container.fields[member] ??= {}).fileTypeLimits = {
                    onlyImages: algorithm.onlyImages,
                    maxSizeInBytes: algorithm.maxSizeInBytes,
                };
            }
        });
    }

    export function register(fileType: FileTypeSymbol, algorithm: IFileTypeAlgorithm): void {
        if (fileType == null)
            throw new Error("fileType is required (did the symbol init()?)");
        if (fileTypes.has(fileType.key))
            throw new Error(`FileType '${fileType.key}' is already registered`);

        fileTypes.set(fileType.key, algorithm);
        symbols.set(fileType.key, fileType);
    }

    export function getAlgorithm(fileType: FileTypeSymbol): IFileTypeAlgorithm {
        const algorithm = fileTypes.get(fileType.key);
        if (algorithm == null)
            throw new Error(`No algorithm registered for FileType '${fileType.key}' (call FileTypeLogic.register)`);
        return algorithm;
    }

    /**
     * The algorithm of a file type that may still be an id-only STUB — a file materialised by a query, whose
     * `fileType` reference the retriever completes only after the row is read. Matched by key when it has one,
     * else by the id SymbolLogic stamped on the registered symbol. Undefined when unregistered.
     */
    export function tryGetAlgorithm(fileType: FileTypeSymbol): IFileTypeAlgorithm | undefined {
        if (fileType.key != null)
            return fileTypes.get(fileType.key);
        if (fileType.id == null)
            return undefined;
        for (const [key, symbol] of symbols)
            if (symbol.id != null && String(symbol.id) == String(fileType.id))
                return fileTypes.get(key);
        return undefined;
    }

    export function isRegistered(fileType: FileTypeSymbol): boolean {
        return fileTypes.has(fileType.key);
    }

    export function registeredKeys(): string[] {
        return [...fileTypes.keys()];
    }
}
