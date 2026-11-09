import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { XMLBuilder, XMLParser } from "fast-xml-parser";
import { EmbeddedEntity, Entity, MixinEntity, ModelEntity, View } from "@altea/altea/data/entity";
import { PropertyRoute, isOwnedPart } from "@altea/altea/data/propertyRoute";
import { tryGetTypeInfo } from "@altea/altea/data/reflection";
import { Localization, type LocalizableMessage } from "@altea/altea/data/utils/localization";
import { pluralize, detectGender, determinersFor } from "@altea/altea/data/utils/naturalLanguage";
import {
    getRegisteredTypes, getRegisteredEnums, getRegisteredObjects, getLocation, getPackageCulture,
    allDeclaredSymbols, getDefaultDescription, getDescriptionOptions, type DescriptionOptionsOverride,
    isModifiableType,
} from "@altea/altea/data/registration";

import { tryResolvePackageDir, resolveAppRoot } from "@altea/altea/server/translations";
import { decodeXmlEntities } from "@altea/altea/server/xml/xmlDocument";
import type { Type, BaseEntity, ViewType } from "@altea/altea/data/entity";

// Port of Signum.Utilities' `LocalizedAssembly` / `LocalizedType` (the model Signum.Translation's code half
// edits) — an in-memory, WRITABLE view of one package's translation file for one culture.
//
// **The central mapping of this half: a Signum ASSEMBLY is an altea PACKAGE.** Signum groups localizable
// types by the .NET assembly that declares them and keeps one `<Assembly>.<culture>.xml` per assembly per
// culture; altea's translations already live per package (`<pkg>/translations/<Base>.<culture>.xml`, see
// core's server/translations.ts), and every registered name knows its owning package through the
// quote-transformer's `__fileInfo` (`getLocation`). So the port is one-to-one, and the files these pages
// write are exactly the files `loadAppTranslations` reads at boot.
//
// Two smaller renames follow from it:
//  - Signum's second grouping level is the C# NAMESPACE; altea has none, so it is the DIRECTORY the type is
//    declared in (`getLocation(name).fileName`'s folder) — the same "which part of the package" question.
//  - `[assembly: DefaultAssemblyCulture("en")]` is `setDefaultCulture("en")` (core's registration leaf),
//    read back per package by `getPackageCulture`.

/** Which of the four labels a localizable type actually has (Signum's DescriptionOptions). */
export interface DescriptionOptions {
    hasDescription: boolean;
    hasPluralDescription: boolean;
    hasGender: boolean;
    hasMembers: boolean;
}

/** One type / enum / container in one culture. `undefined` = not translated (what Sync looks for). */
export interface LocalizedType {
    typeName: string;
    /** The directory inside the package that declares it — the sync grouping (Signum's namespace). */
    folder: string;
    options: DescriptionOptions;
    description?: string;
    pluralDescription?: string;
    gender?: string;
    /** Member NAME (PascalCase, the XML's own casing) → its description. */
    members: Map<string, string | undefined>;
}

export interface LocalizedPackage {
    packageName: string;
    culture: string;
    /** Keyed by type name, in the same order `localizableTypes` returns them. */
    types: Map<string, LocalizedType>;
}

/**
 * Signum's `LocalizedType.IsTypeCompleted` — the type-level labels this type needs are all present.
 * `culture` is the package's culture: the GENDER check applies only where the language HAS genders
 * (Signum's `NaturalLanguageTools.HasGenders`), else every English type would read as incomplete forever.
 */
export function isTypeCompleted(lt: LocalizedType, culture: string): boolean {
    if (lt.options.hasDescription && (lt.description == undefined || lt.description === ""))
        return false;
    if (lt.options.hasPluralDescription && (lt.pluralDescription == undefined || lt.pluralDescription === ""))
        return false;
    if (lt.options.hasGender && determinersFor(culture).length > 0 && (lt.gender == undefined || lt.gender === ""))
        return false;
    return true;
}

// ---- What is localizable, and who owns it ---------------------------------------------------------------

export interface LocalizableType {
    typeName: string;
    packageName: string;
    folder: string;
    options: DescriptionOptions;
    /** The member names, in the XML's PascalCase. */
    members: string[];
    /**
     * The DEFAULT-language text a member is declared with, where that is not in the shared defaults
     * registry. A `msg("This version was CREATED")` keeps its text on the LocalizableMessage INSTANCE
     * (only @niceName / init({niceName}) write to `defaultDescriptions`), so a msg container's masters
     * are read off the container object itself — otherwise the sync would offer the humanised
     * "This version was created" as the English to translate from, which is not what the app shows.
     */
    memberDefaults?: Record<string, string>;
}

let cachedTypes: LocalizableType[] | undefined;

/**
 * Every localizable name in the process, with the package and folder that declares it — Signum's
 * `assembly.GetTypes().Where(t => GetDescriptionOptions(t) != None)`, over altea's four registries:
 * reflected CLASSES (entities + models), ENUMS, message/`msg` CONTAINERS, and SYMBOL containers.
 *
 * Computed once: every registry is filled at import time and frozen after boot.
 */
export function localizableTypes(): LocalizableType[] {
    if (cachedTypes != undefined)
        return cachedTypes;

    const result: LocalizableType[] = [];

    const add = (typeName: string, options: DescriptionOptions, members: string[], memberDefaults?: Record<string, string>,
        locationName?: string): void => {
        const loc = getLocation(locationName ?? typeName);
        if (loc == undefined)
            return; // declared without a FileInfo (a hand-built registration) — no package to file it under
        result.push({ typeName, packageName: loc.packageName, folder: folderOf(loc.fileName), options, members, memberDefaults });
    };

    // Entities, models, embeddeds and mixins: everything, including abstract bases (they carry their own
    // nice name). Which of the four labels each one has is `descriptionOptionsOf`.
    //
    // A VIEW is skipped, on core's reasoning for skipping it in the metadata blob: a View is a
    // query-projection DTO the ENGINE materialises (the sync PgClass / SysColumns family), with no page
    // and no user-facing name, so there is nobody to read a translation of one. Asking for the eleven
    // `Pg*` shapes in every culture is the same noise the blob was cleaned of.
    for (const ctor of getRegisteredTypes())
        if (isModifiableType(ctor))
            add(ctor.name, descriptionOptionsOf(ctor), routeMemberNames(ctor));

    // Enums: a name and its members (Signum: Description | Members).
    for (const [name, enumObject] of getRegisteredEnums())
        add(name,
            { hasDescription: true, hasPluralDescription: false, hasGender: false, hasMembers: true },
            enumMemberNames(enumObject));

    // msg() containers: members only (Signum's Message enums), with each member's declared text.
    for (const [name, obj] of getRegisteredObjects())
        add(name,
            { hasDescription: false, hasPluralDescription: false, hasGender: false, hasMembers: true },
            Object.keys(obj).map(capitalize),
            messageDefaults(obj));

    // Symbol containers (operations, permissions, type conditions), grouped by the key's container half.
    // GOTCHA: `init()` registers a symbol's FileInfo under its full "Container.Member" KEY, never under the
    // container alone — so the container's location has to come from one of its members, or every symbol
    // container silently drops out of the localizable set (and `exportXml` then strips its translations
    // from the file it rewrites).
    const symbolMembers = new Map<string, { members: string[]; anyKey: string }>();
    for (const symbol of allDeclaredSymbols()) {
        const dot = symbol.key.indexOf(".");
        if (dot < 0) continue;
        const container = symbol.key.slice(0, dot);
        const entry = symbolMembers.get(container)
            ?? symbolMembers.set(container, { members: [], anyKey: symbol.key }).get(container)!;
        entry.members.push(symbol.key.slice(dot + 1));
    }
    for (const [container, entry] of symbolMembers)
        add(container, { hasDescription: false, hasPluralDescription: false, hasGender: false, hasMembers: true },
            entry.members, undefined, entry.anyKey);

    result.sort((a, b) => a.typeName.localeCompare(b.typeName));
    return cachedTypes = result;
}

/** The packages that declare something localizable, in dependency-friendly (alphabetical) order. */
export function localizablePackages(): string[] {
    return [...new Set(localizableTypes().map(t => t.packageName))].sort();
}

/** Signum's `[DefaultAssemblyCulture]` — the language a package's code-declared strings are written in. */
export function defaultCultureOf(packageName: string): string {
    return getPackageCulture(packageName) ?? "en";
}

// Which of the four labels a reflected class has. Signum keeps this on the base classes, as an
// INHERITED `[DescriptionOptions]`, and the branches below are those bases one for one — except for
// the MODEL, the single case altea widens.
//
// A class may override the answer with core's `@descriptionOptions`, which is the rest of Signum's
// attribute: the per-type half, for the type the SHAPE gets wrong. It is applied last, and inherited the
// way the attribute is — see {@link overriddenOptions}.
function descriptionOptionsOf(ctor: Type<BaseEntity>): DescriptionOptions {
    return { ...structuralOptionsOf(ctor), ...overriddenOptions(ctor) };
}

/**
 * The `@descriptionOptions` in effect for `ctor`: its own, over any its bases declare.
 *
 * Signum's attribute is INHERITED — that is how `Entity` hands `All` to every entity in the first place —
 * so a declaration on an abstract base has to reach its subclasses here too, and a subclass's own
 * declaration has to win over it. Walking the prototype chain leaf-last is both at once.
 */
function overriddenOptions(ctor: Type<BaseEntity>): DescriptionOptionsOverride {
    const chain: DescriptionOptionsOverride[] = [];
    for (let c: Function | undefined = ctor; c != undefined && c.name !== ""; c = Object.getPrototypeOf(c) as Function | undefined) {
        const own = getDescriptionOptions(c.name);
        if (own != undefined)
            chain.unshift(own);
    }
    return Object.assign({}, ...chain) as DescriptionOptionsOverride;
}

function structuralOptionsOf(ctor: Type<BaseEntity>): DescriptionOptions {

    // A `@part` ROW is Signum's owned `EmbeddedEntity` / `MList` element, so it gets the EMBEDDED options
    // — named, never counted, never inflected — even though altea gives it a table and therefore a class
    // that extends `Entity`.
    //
    // This is the same reasoning `isPartType` is written on ("in Signum a part is not an entity at all"),
    // and the same correction the MODEL branch below already makes: a part is reached through the entity
    // that owns it, has no page, no search page and no query root, and is never preceded by a determiner.
    // The one place its name surfaces is a singular — a query token's type tooltip — which is exactly
    // `hasDescription`.
    //
    // Leaving it on the `Entity` branch put 40-odd owned rows on the sync page waiting for a gender, in
    // German nearly all of them: `HolidayCalendarEntity_Holiday`, five `UserChartEntity_*`, four
    // `Email*_Attachment`. The runtime falls back to `detectGender` over the nice name for the rare
    // consumer that asks (`typeNiceGender`), which is what these types resolved to anyway.
    //
    // `SharedPart` is NOT a part here, exactly as in `isPartType`: more than one owner means it is reached
    // as an ordinary reference, and it keeps the full set. Nor, in LEGACY MODE, is a Signum Part ENTITY
    // (`isOwnedPart`): BPMPortal's AssetEntity is a page with a gender and a plural in Signum's file.
    if (isOwnedPart(ctor))
        return { hasDescription: true, hasPluralDescription: false, hasGender: false, hasMembers: true };

    // Signum's `[DescriptionOptions(All)]` on `Entity`.
    if (isOrExtends(ctor, Entity))
        return { hasDescription: true, hasPluralDescription: true, hasGender: true, hasMembers: true };

    // A MODEL is Signum's `ModifiableEntity` (`Description | Members`) — EXCEPT a ROW MODEL, which also
    // needs the plural and the gender.
    //
    // A manual query is NAMED BY ITS ROW MODEL in altea: there is no QueryDescription to hang a caption
    // on, so a search page's title is that model's PLURAL (`getQueryNiceName` → `nicePluralName`) and the
    // gender is what a determiner-inflecting language needs for "los Clientes". `CustomerRowModel`'s
    // plural is the heading over /find/CustomerRowModel, so it has to be asked for.
    //
    // Every OTHER model is a dialog or a payload — `ClientErrorModel`, the `*RulePack`s, `MoveTreeModel` —
    // shown once, never counted, never preceded by a determiner. Asking those for a plural and a gender
    // added 31 types to the sync page that were already translated, each one waiting on a gender no
    // German rule can derive from a name like "Client-Fehler", for a label nothing reads.
    if (isOrExtends(ctor, ModelEntity)) {
        const isRowModel = ctor.name.endsWith("RowModel");
        return { hasDescription: true, hasPluralDescription: isRowModel, hasGender: isRowModel, hasMembers: true };
    }

    // Signum's `[DescriptionOptions(Members | Description)]` on `ModifiableEntity`: an embedded is
    // named (a line's label, a tab caption) but never counted, so nothing would ever read its plural.
    if (isOrExtends(ctor, EmbeddedEntity))
        return { hasDescription: true, hasPluralDescription: false, hasGender: false, hasMembers: true };

    // Signum's `[DescriptionOptions(Members)]` on `MixinEntity`: a mixin's fields are FLATTENED onto
    // its owner, so only the member names are ever read — the mixin itself is never shown as a thing.
    if (isOrExtends(ctor, MixinEntity))
        return { hasDescription: false, hasPluralDescription: false, hasGender: false, hasMembers: true };

    // Anything else registered under `@reflect` (a bare BaseEntity subclass) gets Signum's
    // `ModifiableEntity` default — named and with members, nothing that has to be inflected.
    return { hasDescription: true, hasPluralDescription: false, hasGender: false, hasMembers: true };
}

function isOrExtends(ctor: Function, base: Function): boolean {
    return ctor === base || ctor.prototype instanceof base;
}

/**
 * A reflected class's member names, in the XML's PascalCase — Signum's
 * `GetMembers(type)` under `BindingFlags.DeclaredOnly`: the type's OWN members, one level deep, and
 * nothing it inherits.
 *
 * Both halves of that matter, and both were wrong here.
 *
 * ONE LEVEL. A translation names a member under the type that DECLARES it — that is the pair
 * `FieldInfo.niceToString()` resolves (see Localization.Internal.memberNiceName: "`typeName` is the type
 * that declares the member … and never a path"), and the pair core's metadata blob is keyed by (see
 * reflectionServer's ownMembersOf, which filters to depth 1 for exactly this reason). Walking
 * `generateRoutes` instead expanded every embedded and mixin member under every owner that reaches it —
 * `ExceptionEntity.StackTrace[BigStringMixin].File.FileName` and 798 more like it — so the sync page
 * asked for translations of paths no lookup will ever perform. It also handed back NOTHING for a `@part`,
 * which may not root a route; `memberPaths` is the accessor that answers for one.
 *
 * DECLARED ONLY. `id` / `ticks` live on `Entity`, so without this every entity in the process repeats
 * them (261 of them here) — and answering them is useless besides, because a base's translation is not
 * inherited by its subtypes on the way out either: the blob is built per type with
 * `declaredMember(ctor.name, member)`. One entry under the declaring type is the only one that can be
 * read, which is the entry Signum writes.
 */
function routeMemberNames(ctor: Type<BaseEntity>): string[] {
    const inherited = baseMembersOf(ctor);
    return ownMembersOf(ctor)
        .filter(p => !inherited.has(p))
        .map(capitalizePath);
}

// Depth 1 of a type's routes — core's `ownMembersOf`, same rule and same reason. `memberPaths` rather
// than `generateRoutes` so a `@part` answers with its own members instead of an empty list.
const ownMembersCache = new Map<Type<BaseEntity>, string[]>();
function ownMembersOf(ctor: Type<BaseEntity>): string[] {
    let members = ownMembersCache.get(ctor);
    if (members == undefined)
        ownMembersCache.set(ctor, members = PropertyRoute.memberPaths(ctor)
            .filter(p => p !== "" && !/[.\/\[\]]/.test(p))
            // A member the model marks as machinery has no label to ask for — see
            // FieldInfo.avoidTranslation, which `@rowOrder` sets.
            .filter(p => tryGetTypeInfo(ctor)?.fields?.[p]?.avoidTranslation !== true)
            // A `@copyMetadataFrom` field has no caption of its own: it reads its SOURCE property's.
            .filter(p => tryGetTypeInfo(ctor)?.fields?.[p]?.copiedFrom == null));
    return members;
}

// What the nearest REGISTERED base contributes, so a member is named once, under its declaring type.
// Only a registered base is consulted: it is the one that has an entry of its own to hold the member
// (`Entity` and `ModelEntity` are registered and do appear in the localizable set), and it is the only
// one `memberPaths` can be asked about safely.
function baseMembersOf(ctor: Type<BaseEntity>): Set<string> {
    const registered = registeredTypeSet();
    for (let base = Object.getPrototypeOf(ctor) as Function; typeof base === "function"; base = Object.getPrototypeOf(base) as Function)
        if (registered.has(base as Type<BaseEntity>))
            return new Set(ownMembersOf(base as Type<BaseEntity>));
    return new Set();
}

let registeredSet: Set<Type<BaseEntity> | ViewType<View>> | undefined;
function registeredTypeSet(): Set<Type<BaseEntity> | ViewType<View>> {
    return registeredSet ??= new Set(getRegisteredTypes());
}

function enumMemberNames(enumObject: object): string[] {
    // A numeric TS enum is a two-way map; the NAME keys are the non-numeric ones. NEGATIVE values count:
    // `UserState.New = -1` puts a "-1" key in the reverse map, and a filter of `/^\d+$/` let it through as
    // a member, so the sync page asked for a German translation of "-1".
    return Object.keys(enumObject).filter(k => !/^-?\d+$/.test(k));
}

// A msg container's members are LocalizableMessage instances; their `defaultDescription` is the text the
// author wrote, and the app falls back to the inferred one when they wrote none — which is exactly the
// pair `niceToString()` resolves, so the master reads as the app does.
function messageDefaults(obj: object): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [member, value] of Object.entries(obj)) {
        const text = (value as LocalizableMessage | undefined)?.niceToString?.();
        if (typeof text === "string" && text !== "?")
            result[capitalize(member)] = text;
    }
    return result;
}

function capitalize(s: string): string {
    return s.length === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1);
}

// "address.city" → "Address.City" — the casing Signum's XML uses and the one core's resolver probes
// (Localization.Internal.tryRouteNiceName tries both the raw and the capitalized path).
function capitalizePath(path: string): string {
    return path.replace(/(^|[.\]/])([a-z])/g, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

function folderOf(fileName: string): string {
    const i = fileName.lastIndexOf("/");
    return i < 0 ? "" : fileName.slice(0, i);
}

// ---- The files -------------------------------------------------------------------------------------------

// `trimValues: false` because a translation's OUTER SPACE IS PART OF IT: Signum writes
// "Standardautorisierung: " and "Nicht autorisiert, um … zu {0} " with the trailing space that separates
// the label from whatever the caller appends. The parser's default would eat it on read, and — now that
// the port and the sync page both write files back — bake the loss into the file.
//
// Entities: decoded on read by xmlDocument's one-pass `decodeXmlEntities` and encoded on write by `escapeAttribute`,
// not by fast-xml-parser — it decodes named references but leaves NUMERIC ones, so a Signum line break (`&#xA;`) was
// read as the literal text and written back as `&amp;#xA;`. Line breaks are written as `&#xA;`, as .NET's XmlWriter
// (and so every Signum file) does: a raw newline in an attribute would be normalized to a space by a conforming reader.
const parser = new XMLParser({
    ignoreAttributes: false, attributeNamePrefix: "", trimValues: false,
    processEntities: false, attributeValueProcessor: (_name, value) => decodeXmlEntities(value),
    isArray: n => n === "Type" || n === "Member",
});
const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: "", format: true, indentBy: "  ", suppressEmptyNode: true, processEntities: false });

/** An attribute value as .NET's XmlWriter writes it: the markup characters and the whitespace a reader would normalize. */
export function escapeAttribute(value: string): string {
    return value.replace(/[&<>"\r\n\t]/g, c => c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "\"" ? "&quot;"
        : c === "\r" ? "&#xD;" : c === "\n" ? "&#xA;" : "&#x9;");
}

/** Every string attribute of the type nodes (and their members), escaped — the builder writes them as they are. */
function escapeNodes(nodes: Record<string, unknown>[]): Record<string, unknown>[] {
    return nodes.map(n => Object.fromEntries(Object.entries(n).map(([k, v]) => [k,
        typeof v === "string" ? escapeAttribute(v) : Array.isArray(v) ? escapeNodes(v as Record<string, unknown>[]) : v])));
}

/** The `translations/` directory of a package, created on demand. undefined if the package is not installed. */
export function translationsDirOf(packageName: string, create = false): string | undefined {
    const pkgDir = tryResolvePackageDir(packageName, resolveAppRoot()) ?? resolveAppRootIfSelf(packageName);
    if (pkgDir == undefined)
        return undefined;
    const dir = join(pkgDir, "translations");
    if (!existsSync(dir)) {
        if (!create)
            return dir; // the caller only wanted the path (a read will simply find no file)
        mkdirSync(dir, { recursive: true });
    }
    return dir;
}

// The APPLICATION's own package cannot be resolved through node_modules from itself, so fall back to the
// app root when the name matches (`loadAppTranslations` makes the same distinction).
function resolveAppRootIfSelf(packageName: string): string | undefined {
    const root = resolveAppRoot();
    try {
        const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: string };
        return pkg.name === packageName ? root : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The file-name BASE a package's translation files use ("Altea.Tour" in `Altea.Tour.de.xml`).
 *
 * Read off whatever files the directory already has, so a hand-chosen base (`Altea.AuthAzureAD` for
 * `@altea/altea-auth-azuread`) is preserved; derived from the package name only when the directory is
 * empty. There is no other source — Signum gets it from the assembly name, which altea has no counterpart
 * for once the scope is stripped.
 */
export function fileBaseOf(packageName: string): string {
    const dir = translationsDirOf(packageName);
    if (dir != undefined && existsSync(dir)) {
        for (const file of readdirSync(dir)) {
            const m = /^(.*)\.[A-Za-z]{2}(?:-[A-Za-z]{2})?\.xml$/.exec(file);
            if (m != null)
                return m[1];
        }
    }
    // "@altea/altea-concurrent-user" → "Altea.ConcurrentUser": the FRAMEWORK segment, a dot, then the rest
    // run together. That is what every file already in the tree does (`Altea.AuthResetPassword`,
    // `Altea.TimeMachine`, `Altea.WhatsNew`) and it mirrors Signum's one-dot assembly names; joining every
    // segment with a dot instead produced `Altea.Concurrent.User` the first time a package got a file.
    const [first, ...rest] = packageName.replace(/^@[^/]+\//, "").split("-");
    const base = capitalize(first);
    return rest.length === 0 ? base : `${base}.${rest.map(capitalize).join("")}`;
}

export function translationFilePath(packageName: string, culture: string, create = false): string | undefined {
    const dir = translationsDirOf(packageName, create);
    return dir == undefined ? undefined : join(dir, `${fileBaseOf(packageName)}.${culture}.xml`);
}

export function translationFileExists(packageName: string, culture: string): boolean {
    const path = translationFilePath(packageName, culture);
    return path != undefined && existsSync(path);
}

/**
 * Signum's `LocalizedAssembly.ImportXml(assembly, culture, forceCreate)` — the package's DECLARED shape for
 * a culture, filled in from its file where one exists. Every localizable type is present (with undefined
 * labels where nothing is translated), which is what makes the sync a straight comparison.
 */
export function importXml(packageName: string, culture: string): LocalizedPackage {
    const path = translationFilePath(packageName, culture);
    const stored = path != undefined && existsSync(path)
        ? parseTranslationXml(readFileSync(path, "utf8"))
        : new Map<string, StoredType>();

    // Signum's `assembly.IsDefault` branch in LocalizedType.ImportXml: the package's SOURCE language has
    // no file to read — its strings live in the CODE (@niceName / msg() / init({ niceName })), with the
    // humanised identifier below them. Without this the master side would be empty and the sync would
    // never offer anything to translate, which is the whole point of the page.
    const isDefault = culture === defaultCultureOf(packageName);

    const types = new Map<string, LocalizedType>();
    for (const t of localizableTypes()) {
        if (t.packageName !== packageName)
            continue;

        const s = stored.get(t.typeName);
        const declared = isDefault ? getDefaultDescription(t.typeName) : undefined;

        const description = t.options.hasDescription
            ? s?.description ?? (isDefault ? declared?.description ?? Localization.Internal.niceNameFromTypeName(t.typeName) : undefined)
            : undefined;

        types.set(t.typeName, {
            typeName: t.typeName,
            folder: t.folder,
            options: t.options,
            description,
            // The plural and the gender are DERIVED from the description in EVERY culture, not just the
            // package's own — Signum's ImportXml gates only the `[PluralDescription]` / `[Gender]`
            // attribute fallbacks on `IsDefault`, and then falls through to
            // `NaturalLanguageTools.Pluralize(description, assembly.Culture)` whatever the culture is.
            //
            // This is not a nicety: Signum's exporter OMITS both attributes whenever they equal the
            // derived value, so a translated file legitimately carries `Description="Ausnahme"` alone.
            // Gating the derivation on `isDefault` as well made every such type read back as incomplete —
            // 113 of the 244 types the sync page was asking for were already translated right here.
            pluralDescription: !t.options.hasPluralDescription ? undefined
                : s?.pluralDescription ?? (description == undefined ? undefined
                    : (isDefault ? declared?.pluralDescription : undefined) ?? pluralize(description, culture)),
            gender: !t.options.hasGender ? undefined
                : s?.gender ?? (description == undefined ? undefined
                    : (isDefault ? declared?.gender : undefined) ?? detectGender(description, culture)),
            members: new Map(t.members.map(m => [
                m,
                storedMember(s, m) ?? (isDefault ? defaultMemberDescription(t.typeName, m, t) : undefined),
            ])),
        });
    }
    return { packageName, culture, types };
}

/**
 * What the FILE says about one member, tolerating the other spelling of its first letter.
 *
 * Signum names a message member camelCase — `JavascriptMessage.cancel`, `addFilter`, `searchForResults` —
 * where altea names the same member PascalCase: `messageDefaults` and `routeMemberNames` both capitalize,
 * so `Cancel` is what the declared set holds and what `exportXml` writes. A file CONVERTED from Signum
 * arrives in Signum's spelling, and an exact lookup reads every one of those as MISSING: the sync stubs
 * `Cancel` while `exportXml`, which writes only what the process declares, drops `cancel` — and a German
 * translation that was sitting in the file is gone (eleven of them in `JavascriptMessage` alone).
 *
 * Probing both spellings is what the RUNTIME already does for the same reason (see
 * `Localization.Internal.tryMemberNiceName`: "Signum's XML uses the PascalCase C# name; altea's members
 * are camelCase. Probe both."). Here it also NORMALISES: the value comes back under altea's name, so the
 * rewrite that follows puts it there and the old spelling disappears for good.
 */
function storedMember(s: StoredType | undefined, member: string): string | undefined {
    if (s == undefined)
        return undefined;

    const exact = s.members.get(member);
    if (exact != undefined)
        return exact;

    const first = member.charAt(0);
    const flipped = first === first.toUpperCase()
        ? first.toLowerCase() + member.slice(1)
        : first.toUpperCase() + member.slice(1);
    return flipped === member ? undefined : s.members.get(flipped);
}

/**
 * Signum's `DescriptionManager.DefaultMemberDescription` — what a member is called when the file says
 * nothing: the text the CODE declares (`@niceName`, an enum member's own label, a `msg()` default), else
 * the humanised identifier. Import fills the package's own culture with it; export leaves it back out of
 * that culture's file, so the two stay each other's inverse.
 */
function defaultMemberDescription(typeName: string, member: string, t: LocalizableType | undefined): string {
    const declared = getDefaultDescription(typeName);
    return declared?.members[member] ?? declared?.members[lowerFirst(member)] ?? t?.memberDefaults?.[member]
        ?? Localization.Internal.niceMemberName(lastSegment(member));
}

/** The localizable set keyed by type name, for the readers that hold only a name (exportXml). */
let typeIndex: Map<string, LocalizableType> | undefined;
function localizableTypeIndex(): Map<string, LocalizableType> {
    return typeIndex ??= new Map(localizableTypes().map(t => [t.typeName, t]));
}

// The declared defaults are keyed by the CODE's own casing (camelCase for a route, PascalCase for an enum
// member / message), while the XML — and therefore `t.members` — is PascalCase throughout.
function lowerFirst(s: string): string {
    return s.replace(/(^|[.\]/])([A-Z])/g, (_, sep: string, ch: string) => sep + ch.toLowerCase());
}

function lastSegment(path: string): string {
    const i = Math.max(path.lastIndexOf("."), path.lastIndexOf("/"));
    return i < 0 ? path : path.slice(i + 1);
}

/**
 * Signum's `LocalizedAssembly.ExportXml()` — write the file back, or DELETE it when nothing is translated
 * any more (Signum's `if (xml == null) File.Delete(path)`), so an empty file never lingers.
 */
export interface ExportOptions {
    /**
     * Write an entry whose text is the EMPTY STRING instead of leaving it out — the placeholder mode
     * TranslationStubs uses, so every untranslated name becomes an empty attribute an editor can find.
     *
     * Empty is not a translation: `isTypeCompleted` and `memberConflict` both treat "" as missing, so a
     * stubbed file still reports exactly the same work on the sync page. Off for an ordinary save, which
     * must keep leaving untranslated names out.
     *
     * It applies to all THREE type-level attributes, not only the description. A derived plural or gender
     * is still omitted — the point of the derivation is that the file does not carry it — but one the
     * stubber emptied on purpose is written, because a gender German cannot derive has no other way of
     * being asked for. See TranslationStubs for why that trade is worth making.
     */
    keepEmpty?: boolean;
}

export function exportXml(pkg: LocalizedPackage, options: ExportOptions = {}): void {
    const path = translationFilePath(pkg.packageName, pkg.culture, true);
    if (path == undefined)
        throw new Error(`Package '${pkg.packageName}' is not installed — nowhere to write its translations`);
    const keepEmpty = options.keepEmpty === true;

    // Signum's ExportXml writes only what cannot be RE-DERIVED on the way back in, and `importXml` is now
    // the same derivation on both sides: a plural or a gender that `pluralize` / `detectGender` would
    // reproduce is left out, and in the package's own culture a member whose text is already its declared
    // default is left out too. Without this the file grows a redundant attribute for nearly every type on
    // the first save, and stops matching the Signum file it was ported from.
    const isDefault = pkg.culture === defaultCultureOf(pkg.packageName);
    const declaredOf = localizableTypeIndex();

    const typeNodes: Record<string, unknown>[] = [];
    for (const lt of [...pkg.types.values()].sort((a, b) => a.typeName.localeCompare(b.typeName))) {
        const declared = declaredOf.get(lt.typeName);
        const memberNodes = [...lt.members.entries()]
            .filter(([name, d]) => d != undefined && (d !== "" || keepEmpty)
                && !(isDefault && d === defaultMemberDescription(lt.typeName, name, declared)))
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([name, description]) => ({ Name: name, Description: description! }));

        // A type-level label is a NOUN PHRASE, so surrounding whitespace in one is always a slip — eight
        // of them arrived through the sync page, where a machine translator returns "Ayuda consulta " and
        // the suggestion is saved as offered. Trimming on the way out heals them on the next save of any
        // kind, and keeps a space out of the nice name a page renders.
        //
        // MEMBERS are deliberately NOT trimmed: there the space is load-bearing. `And` is `" und "` and
        // `Or` is `" oder "` because the filter builder concatenates them between terms, and altea-help
        // writes whole sentences in fragments — `" automatisch vom System"`, `" (fakultativ)"`. Trimming
        // those would silently run the words together.
        const description = (lt.description ?? "").trim();
        // A stub has no text to write attributes FROM, so under keepEmpty a type is kept for its members
        // alone, and an attribute the stubber emptied is written out as the placeholder it asked for.
        //
        // The three are distinguished by `undefined` vs `""`: nothing to say versus a slot waiting to be
        // filled. Only the stubber ever produces the second, and only under keepEmpty, so an ordinary
        // save is unchanged.
        const stubbedDescription = keepEmpty && lt.description === "";
        const stubbedPlural = keepEmpty && lt.pluralDescription === "";
        const stubbedGender = keepEmpty && lt.gender === "";
        const pluralText = (lt.pluralDescription ?? "").trim();
        const genderText = (lt.gender ?? "").trim();
        const plural = pluralText === "" || (description !== "" && pluralText === pluralize(description, pkg.culture))
            ? "" : pluralText;
        const gender = genderText === "" || (description !== "" && genderText === detectGender(description, pkg.culture))
            ? "" : genderText;

        const stubbed = stubbedDescription || stubbedPlural || stubbedGender;
        if (description === "" && plural === "" && gender === "" && !stubbed && memberNodes.length === 0)
            continue;

        const node: Record<string, unknown> = { Name: lt.typeName };
        if (description !== "" || stubbedDescription) node.Description = description;
        if (plural !== "" || stubbedPlural) node.PluralDescription = plural;
        if (gender !== "" || stubbedGender) node.Gender = gender;
        if (memberNodes.length > 0) node.Member = memberNodes;
        typeNodes.push(node);
    }

    if (typeNodes.length === 0) {
        if (existsSync(path))
            unlinkSync(path);
        return;
    }

    const xml = builder.build({
        "?xml": { version: "1.0", encoding: "utf-8", standalone: "yes" },
        Translations: { Type: escapeNodes(typeNodes) },
    }) as string;

    // Two cosmetic differences from what the builder emits, both so the file stays line-comparable with the
    // Signum file it was ported from — these are read side by side for years after a port:
    //  - `'` is escaped to `&apos;`, which is legal but which Signum does not do. An apostrophe needs no
    //    escaping inside a double-quoted attribute and every value here is one, so put them back; the
    //    escapes that MATTER (&, <, >, ") are untouched.
    //  - a self-closing tag comes out as `.../>` where .NET's XmlWriter puts a space before the slash.
    writeFileSync(path, xml.replace(/&apos;/g, "'").replace(/([^ ])\/>/g, "$1 />"), "utf8");
}

export interface StoredType {
    description?: string;
    pluralDescription?: string;
    gender?: string;
    members: Map<string, string>;
}

export function parseTranslationXml(xml: string): Map<string, StoredType> {
    const doc = parser.parse(xml) as { Translations?: { Type?: RawType[] } };
    const result = new Map<string, StoredType>();
    // A type may appear MORE THAN ONCE, and the blocks are MERGED rather than the last one winning.
    //
    // A converted file routinely repeats one: TranslationConverter emits a snippet per rename target, and
    // several of Signum's types can land on one of altea's — `QueryAllowedRule` takes its own description
    // plus the members Signum keeps on the generic `AllowedRule\`2` and `AllowedRuleCoerced\`2`. Letting
    // the last block win would silently drop the other two, which is the opposite of what duplicating
    // them is for. Merging is also what makes "write more than the package declares and let the first
    // synchronization simplify" true: `exportXml` writes one block per type, so the file self-heals.
    //
    // First non-empty wins, so the order of the blocks does not matter as long as they agree.
    for (const t of doc.Translations?.Type ?? []) {
        if (t.Name == undefined) continue;
        const name = String(t.Name);
        const existing = result.get(name) ?? { members: new Map<string, string>() };
        existing.description ??= t.Description == undefined ? undefined : String(t.Description);
        existing.pluralDescription ??= t.PluralDescription == undefined ? undefined : String(t.PluralDescription);
        existing.gender ??= t.Gender == undefined ? undefined : String(t.Gender);
        for (const m of t.Member ?? [])
            if (m.Name != undefined && m.Description != undefined && !existing.members.has(String(m.Name)))
                existing.members.set(String(m.Name), String(m.Description));
        result.set(name, existing);
    }
    return result;
}

interface RawType {
    Name?: string; Description?: string; PluralDescription?: string; Gender?: string;
    Member?: { Name?: string; Description?: string }[];
}

// Referenced so the Entity base stays in the module graph for consumers that only import this file.
void Entity;
