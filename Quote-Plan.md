# `q(…)`: quoting lambdas without type information

Status: done on branch `ts7-q` for altea and one application, except the points under *Open*. ts-patch
(`tspc`) is gone: the build is plain `tsc -b` on TypeScript 7 and emits declarations only.
It replaces the `$`-prefix design of branch `ts7`, which is kept for reference and not merged.

## The rule

A lambda is quoted when it is written as the argument of `q`:

```ts
table(ProductEntity)
    .filter(q(a => a.price > 100))
    .orderBy(q(a => a.name))
    .skip(20).top(10)
    .toArray()

ctx.subCtx(q(a => a.name))        token(q(a => a.id))        { property: q(a => a.quantity) }
```

- The rule is syntax, so the transformer needs no type checker. That is what lets it run as a per-file text
  transform, and what a TypeScript 7 pipeline needs, where a transformer cannot ask for types.
- `q` is a global declared in `quote-transformer/quoted`. It is never called: the transformer replaces
  `q(lambda)` by `Object.assign(lambda, { __quoted: () => tree })`. If the transformer did not run, the
  code fails at once with `q is not defined`.
- `Quoted<T>` requires `__quoted`. A lambda passed without `q` to a parameter that needs a tree is a
  compile error instead of a runtime one.
- `q(x)` where `x` is not a lambda written in place (a variable, a function expression, a call, no
  argument, two arguments) is a transformer error, TS9876. So is a lambda that cannot be quoted, such as
  one with a block body.
- A `q` the file declares itself (parameter, variable, function, import) is not the quote. A local named
  `q` around a quoting `q(…)` shadows the global, so the local has to be renamed.
- Method names are unchanged: no prefix, no overload split. `@quoted` methods are as before.
- `q` is the only function that quotes; `withQuoted` is gone. Besides a lambda it takes:
  - a function with one `return`, for a member written in terms of `this`:
    `Person.prototype.isAdult = q(function (this: Person) { return this.age >= 18; })`;
  - two arguments, `q(runs, expression)`: the first is what executes, the second is what is quoted and
    attached to it. For a body that has to diverge from its expression, typically with the null guards SQL
    does not need.
- What runs keeps its own quoted lambdas: a `q` inside a quoted function still gets its tree, so a member
  called in memory can hand it to a query. The outer tree reads through it and has the lambda itself.

### The signature of `q`

```ts
function q<A extends unknown[], R>(lambda: (...args: A) => R): Quoted<(...args: A) => R>;
```

The parameter types of the lambda arrive from where the result goes, through return-type inference.
Declaring `q` over one function type `F` breaks as soon as that place is optional or a union
(`count(p?: Quoted<…>)`, `property: Quoted<…> | string`): the other members of the union become candidates
for `F`. Declared by parameter list and result it works in all of these, with generic results
(`map(q(a => ({ … })))`), several lambdas in one call and overloads.

A `q` whose result goes nowhere typed has `unknown` parameters; write them out: `q((a: OrderEntity) => …)`.

### A type parameter inferred from a sibling prop

```tsx
<EntityTable ctx={ctx.subCtx(q(o => o.details))} columns={c => [
    { property: q(a => a.product), template: dc => <EntityLine ctx={dc.subCtx(q(a => a.product))} /> },
    { property: q(a => a.quantity) },
]} />
```

The row type of `EntityTable` is inferred from `ctx`. A `q(…)` call in another prop of the same element is
checked before that inference is finished, so its `a` would be `unknown`. TypeScript checks a lambda late
only if it has a parameter with no type written on it, so `columns` is always a function of the table
(`EntityTableController`), written `c => […]`: not `() => […]`, and not with the parameter annotated.
A plain call does not have the problem, because its arguments are inferred left to right.

Any generic component that takes a quoted lambda beside the prop its type parameter comes from needs the
same shape.

## How the code was converted

From the commit before the `$` work, with the type-driven transformer still in place: one program over the
whole workspace, every lambda the type rule quoted was recorded (4844, in 534 files) and wrapped in
`q(…)`. Then `__quoted` became required and the trigger was replaced. Nine files had a local `q` to
rename; seven places in the framework built or passed quoted lambdas by hand and were retyped.

For other applications there are four upgrade steps, run in order by `altea-upgrade`:

| Step | What it does |
|---|---|
| `Upgrade_20261222_QuoteWithQ` | The code: wraps quoted lambdas in `q(…)`, renames `withQuoted`, makes `EntityTable` columns a function. Text only, and deliberately rough. |
| `Upgrade_20261223_RunFromSources` | `alteaSource()` in the vite configs, source entries in `index.html`, `withEnv.mjs` and `launch.json`, `vite.emittedJs.ts` deleted. |
| `Upgrade_20261224_TypeScript7` | `tspc` becomes `tsc` everywhere, `ts-patch` leaves the hoist list, the editor tasks say what they now do. |
| `Upgrade_20261225_FullStackLaunch` | vite accepts the environment `local` again; the full-stack launch is one configuration and asks for the environment once. |

The code step, applied to the original files of altea and the application, reproduces 88 % of the exact
conversion (4104 of 4669, 38 extra); the compiler reports the rest, because a missing `q` no longer
compiles. The three configuration steps, applied to the application as it was before this work, give
files identical to the ones written by hand, with no warnings — also with the application renamed.

Left to do by hand after them: `pnpm install`, and deleting every `dist` once.

## The hosts

Nothing runs compiled JavaScript. `tsc -b` is the type check and emits only the declarations the packages
reference each other through (`emitDeclarationOnly` in `presets/base.json`); the transformer is not a
compiler plugin any more, and the `ts-patch` dependency is removed. A forced build of the whole workspace
took about four minutes on TypeScript 6 instead of fifteen to twenty.

**TypeScript 7 only.** `typescript` is 7.1.2, a native compiler driven through its API
(`typescript/sync`, `typescript/ast`): one compiler process per process that needs one, started on first
use. Everything is on it:

- the type check, `tsc -b`: about 20 seconds, forced, for the application and all it references;
- the quote-transformer, which parses with it and writes TEXT EDITS (below);
- the emit of each file, `transpileModule`;
- the runtime compilers, `EvalCompiler` and `DynamicCodeCompiler`, which build programs over files that
  exist only in memory (the compiler reads them through filesystem callbacks), then rewrite and transpile.

The TypeScript 6 package is gone from everything that runs. `@typescript/typescript6` remains as a
development dependency of `altea-monaco`, for TYPES only: the editor's worker runs the TypeScript that
Monaco bundles, and that one has the old API.

**The transformer writes text.** `rewrite.ts` walks the parsed tree once, read-only, and returns
insertions and replacements: `q(` becomes `Object.assign(`, the closing parenthesis becomes
`, { __quoted: () => <tree> })`, `@field(…)` is written in front of a member, and so on. The quote tree is
serialised directly. So there is no tree-to-tree transform, no printer and no diffing: what is not
rewritten is byte for byte as written, a replacement keeps the line breaks of what it removes, and the
only added line is the registrations at the end of the file. A file with none of the trigger words is
not parsed at all.

Against the previous transformer (TypeScript 6 trees, printed), over the 1843 source files of the
workspace: 1691 give the same JavaScript; the other 152 differ in how TypeScript 7 emits (the order of
the names imported from `react/jsx-runtime`, `import X from` for `import X, {} from`, its own class alias
`X_1` in a few more places) and in comments, which a rewritten node now keeps. No line drift. Rewrite
plus emit took 10.9 s where it took 21.4 s.

- `quote-transformer` (an ES module): `transformSource` (the rewrite as text to text, lines preserved,
  with a source map) and `emitSource` (TypeScript's per-file emit). The emit is TypeScript's and not the
  bundler's because esbuild renames a class that refers to itself and leaves a decorated one anonymous,
  and altea reads class names at runtime.
- `@altea/altea/vite.source.mjs`, `alteaSource()`: Vite and vitest run the sources.
- `@altea/altea/register.source.mjs`: the same for plain node, with a cache in
  `node_modules/.cache/altea-source`.
- A package specifier is resolved by reading the package's `exports` (`sourcePaths.mjs`): they still name
  `./dist/**.js`, for the compiler's `types` condition beside it, and the hosts answer with the source
  that stands behind that file. The file itself does not exist.
- `import.meta.url` is replaced by the URL that file would have, because packages find their resources by
  counting folders from `dist` (`dist/server/x.js` → `../../server/Icons`). This is a leftover: the paths
  could count from the source instead, but the deployed server bundle relies on today's depth.
- The runtime compilers call `transformSource` with their own compiler process, so a server runs one
  per compiler and not one more for the rewrite. `EvalModuleRegistry` loads a workspace module from its
  source, found through the package's `exports` like everywhere else.

## Verified

With every package's `dist` deleted and rebuilt by `tsc -b` (1824 declaration files, no JavaScript):

- `tsc -b` over every package: no errors.
- Transformer tests: 77 passed, nine of them for the rule above.
- Stored scripts: the application's 12 eval tests pass (type errors on the author's line, the import
  allow-list, a lambda in a script lowered to SQL, validation on save, declarations for the editor).
- Generated code: checked by hand with a scratch module — type errors, an unquotable lambda, implicit
  imports, compile and load of an entity with its fields and a quoted lambda. It has no tests of its own.
- altea core suite: 1716 passed, 20 skipped.
- The other packages: 506 passed and the 3 machine-learning failures that were there before.
- Client, server and terminal bundles build, with the same counts of quoted lambdas and field descriptors
  as before; no `q(` call is left in them.
- The terminal's read-only `check` and the API host start, from their source entries, give the output
  they gave from compiled JavaScript. The Vite dev server serves 192 source files and nothing from `dist`.

## Open

- **Stored scripts.** Query source kept as data (eval, workflow, dynamic) is compiled at runtime against
  the same types, so a script that passes a bare lambda to a quoted parameter stops compiling until it is
  rewritten. Nothing migrates that data yet.
- **The bundled server and code compiled at runtime.** A stored script or a generated module imports
  application and framework modules by path at runtime. Unbundled, the loader answers with the source and
  the module is the one already loaded. In the single-file server bundle there is no loader and no
  compiled JavaScript beside it any more, so such an import has nothing to load. Whether this worked from
  the bundle before is not known; it has not been run.
- **The native compiler in production.** The runtime compilers start TypeScript's native binary inside
  the server, so the image needs the platform package of `typescript` at runtime. It is a dependency of
  the packages that use it; the Docker build has not been run.
- **A wrong option type crashes the compiler process** (a string where an enum number is expected), which
  ends that API instance. The typed API prevents it; a host that builds options from data should validate.
