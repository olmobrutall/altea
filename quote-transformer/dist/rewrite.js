import * as fs from "node:fs";
import * as path from "node:path";
import * as ast from "typescript/ast";
import { NodeFlags, SyntaxKind } from "typescript/ast";
class QuoteError {
    node;
    message;
    constructor(node, message) {
        this.node = node;
        this.message = message;
    }
}
const packageInfoCache = new Map();
function findNearestPackage(startDir) {
    const chain = [];
    let dir = startDir;
    while (true) {
        const cached = packageInfoCache.get(dir);
        if (cached !== undefined) {
            for (const d of chain)
                packageInfoCache.set(d, cached);
            return cached;
        }
        chain.push(dir);
        let resolved;
        const pkgPath = path.join(dir, "package.json");
        try {
            if (fs.existsSync(pkgPath)) {
                const json = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
                // Nearest package.json wins even if it lacks a "name" (→ no location).
                resolved = typeof json.name === "string" ? { name: json.name, dir } : null;
            }
        }
        catch {
            resolved = null;
        }
        if (resolved !== undefined) {
            for (const d of chain)
                packageInfoCache.set(d, resolved);
            return resolved;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            for (const d of chain)
                packageInfoCache.set(d, null);
            return null;
        }
        dir = parent;
    }
}
function resolveSourceLocation(fileName) {
    if (!fileName)
        return null;
    const abs = path.resolve(fileName);
    const pkg = findNearestPackage(path.dirname(abs));
    if (pkg == null)
        return null;
    const rel = path.relative(pkg.dir, abs).split(path.sep).join("/");
    return { packageName: pkg.name, fileName: rel };
}
const FILE_INFO_LOCAL = "__fileInfo";
// The reflection module, by specifier: './reflection', '../data/reflection', '@altea/altea/data/reflection', …
// It exports 'field' and the register* functions, so any value import from it can carry an injected one.
const REFLECTION_MODULE = /(^|\/)reflection$/;
const REFLECT_ANCHOR = new Set(["reflect"]);
const OBJECT_ANCHOR = new Set(["msg", "reflect"]);
// @reflect, @entity and @part all inject @field: entities, part entities, models, DTOs, views.
const FIELD_INJECTING_DECORATORS = new Set(["reflect", "entity", "part"]);
const LOCATION_REGISTRATION_CALLS = new Set(["registerEnum", "registerObject"]);
const DEFAULT_SCOPE_CALLS = new Set(["setDefaultCulture", "setDefaultDatabaseSchema"]);
// The interfaces that only refine a Symbol class, by the class `init()` has to instantiate.
const SYMBOL_CLASS_OF = {
    ExecuteSymbol: "OperationSymbol",
    DeleteSymbol: "OperationSymbol",
    ConstructSymbol: "OperationSymbol",
};
// Type names that map to a value by NAME (in logic/schema/dbType), so they stay plain `typeName` strings
// and never get a `() => X` thunk — even though Date / Decimal are runtime classes.
const VALUE_TYPE_NAMES = new Set([
    "Number", "String", "Boolean", "BigInt", "Date", "Decimal",
    "PlainDate", "PlainDateTime", "PlainTime", "Instant", "ZonedDateTime",
    "Duration", "PlainYearMonth", "PlainMonthDay",
    "Blob",
]);
// The branded primitive aliases of data/basics, by the constructor of the primitive they brand.
const PRIMITIVE_ALIASES = {
    short: "Number", int: "Number", long: "Number", float: "Number",
    uuid: "String", uuid7: "String",
};
const BINARY_OPERATORS = new Map([
    [SyntaxKind.AsteriskAsteriskToken, "**"],
    [SyntaxKind.AsteriskToken, "*"], [SyntaxKind.SlashToken, "/"], [SyntaxKind.PercentToken, "%"],
    [SyntaxKind.PlusToken, "+"], [SyntaxKind.MinusToken, "-"],
    [SyntaxKind.LessThanLessThanEqualsToken, "<<"], [SyntaxKind.GreaterThanGreaterThanToken, ">>"],
    [SyntaxKind.GreaterThanGreaterThanGreaterThanToken, ">>>"],
    [SyntaxKind.LessThanToken, "<"], [SyntaxKind.LessThanEqualsToken, "<="],
    [SyntaxKind.GreaterThanToken, ">"], [SyntaxKind.GreaterThanEqualsToken, ">="],
    [SyntaxKind.InstanceOfKeyword, "instanceof"],
    [SyntaxKind.EqualsEqualsToken, "=="], [SyntaxKind.EqualsEqualsEqualsToken, "==="],
    [SyntaxKind.ExclamationEqualsToken, "!="], [SyntaxKind.ExclamationEqualsEqualsToken, "!=="],
    [SyntaxKind.AmpersandToken, "&"], [SyntaxKind.BarToken, "|"], [SyntaxKind.CaretToken, "^"],
    [SyntaxKind.AmpersandAmpersandToken, "&&"], [SyntaxKind.BarBarToken, "||"],
    [SyntaxKind.QuestionQuestionToken, "??"],
]);
const PREFIX_OPERATORS = new Map([
    [SyntaxKind.PlusToken, "+u"], [SyntaxKind.MinusToken, "-u"], [SyntaxKind.TildeToken, "~"], [SyntaxKind.ExclamationToken, "!"],
]);
export function rewrite(sourceFile, fileName) {
    const text = sourceFile.text;
    const edits = [];
    const errors = [];
    const startOf = (node) => node.getStart(sourceFile);
    const raw = (node) => text.slice(startOf(node), node.end);
    function insert(position, inserted) {
        edits.push({ start: position, end: position, text: inserted, order: edits.length });
    }
    // A replacement keeps the line breaks of what it removes, so the lines after it stay where they were.
    function replace(start, end, replacement) {
        for (let i = edits.length - 1; i >= 0; i--)
            if (edits[i].start >= start && edits[i].end <= end)
                edits.splice(i, 1);
        const removed = countLineBreaks(text.slice(start, end));
        const kept = countLineBreaks(replacement);
        edits.push({ start, end, text: replacement + "\n".repeat(Math.max(0, removed - kept)), order: edits.length });
    }
    function addError(node, message) {
        const start = startOf(node);
        errors.push({ code: 9876, message, start, length: node.end - start });
    }
    // ---- q(...) -----------------------------------------------------------------------------------------------
    // A lambda is quoted when it is the argument of `q`: `q(a => a.name)`. Nothing else is: the rule is
    // syntax, so no type information is needed. `q` is a global that is never called, because the call is
    // replaced here by the lambda carrying its expression tree.
    function isQuoteCall(node) {
        return ast.isIdentifier(node.expression) && node.expression.text == "q" && !declaresLocally(node, "q");
    }
    // Whether `name` is a parameter, a variable, a function, a class or an import in a scope around `node`:
    // a file's own `q` is not the quote.
    function declaresLocally(node, name) {
        const binds = (binding) => binding == undefined ? false
            : ast.isIdentifier(binding) ? binding.text == name
                : binding.elements.some(element => !ast.isOmittedExpression(element) && binds(element.name));
        const declares = (statement) => {
            if (ast.isVariableStatement(statement))
                return statement.declarationList.declarations.some(declaration => binds(declaration.name));
            if (ast.isFunctionDeclaration(statement) || ast.isClassDeclaration(statement))
                return statement.name?.text == name;
            if (ast.isImportDeclaration(statement)) {
                const clause = statement.importClause;
                const bindings = clause?.namedBindings;
                return clause?.name?.text == name
                    || (bindings != undefined && (ast.isNamespaceImport(bindings)
                        ? bindings.name.text == name
                        : bindings.elements.some(element => element.name.text == name)));
            }
            return false;
        };
        for (let scope = node.parent; scope != undefined; scope = scope.parent) {
            if (ast.isFunctionLike(scope) && scope.parameters.some(parameter => parameter.kind == SyntaxKind.Parameter && binds(parameter.name)))
                return true;
            if ((ast.isSourceFile(scope) || ast.isBlock(scope) || ast.isModuleBlock(scope) || ast.isCaseClause(scope) || ast.isDefaultClause(scope))
                && scope.statements.some(declares))
                return true;
            if ((ast.isForStatement(scope) || ast.isForOfStatement(scope) || ast.isForInStatement(scope))
                && scope.initializer != undefined && ast.isVariableDeclarationList(scope.initializer)
                && scope.initializer.declarations.some(declaration => binds(declaration.name)))
                return true;
            if (ast.isCatchClause(scope) && scope.variableDeclaration != undefined && binds(scope.variableDeclaration.name))
                return true;
        }
        return false;
    }
    // The lambda of a well-formed `q(lambda)`, else undefined.
    function quotedLambdaOf(node) {
        if (!ast.isCallExpression(node) || !isQuoteCall(node) || node.arguments.length != 1)
            return undefined;
        const lambda = node.arguments[0];
        return ast.isArrowFunction(lambda) ? lambda : undefined;
    }
    // What stands between the single argument and the closing parenthesis, without a trailing comma.
    function afterArgument(call, argument) {
        return text.slice(argument.end, call.end - 1).replace(",", "");
    }
    function openParenEnd(call) {
        return text.indexOf("(", (call.typeArguments ?? [call.expression]).at(-1).end) + 1;
    }
    // ---- Expression → the text of its tree --------------------------------------------------------------------
    const list = (items) => "[" + items.join(", ") + "]";
    function typeNodeName(type) {
        switch (type.kind) {
            case SyntaxKind.NumberKeyword: return "number";
            case SyntaxKind.StringKeyword: return "string";
            case SyntaxKind.BooleanKeyword: return "boolean";
        }
        if (ast.isTypeReferenceNode(type) && ast.isIdentifier(type.typeName)) {
            // `x as Lite<T>` targets the entity type T: the binder narrows the lite's reference to T.
            if (type.typeName.text === "Lite" && type.typeArguments?.length === 1)
                return typeNodeName(type.typeArguments[0]);
            return type.typeName.text;
        }
        if (ast.isUnionTypeNode(type)) {
            const named = type.types.filter(t => t.kind != SyntaxKind.NullKeyword &&
                t.kind != SyntaxKind.UndefinedKeyword &&
                !(ast.isLiteralTypeNode(t) && t.literal.kind == SyntaxKind.NullKeyword));
            if (named.length == 1)
                return typeNodeName(named[0]);
        }
        if (ast.isParenthesizedTypeNode(type))
            return typeNodeName(type.type);
        return undefined;
    }
    function quoteAll(nodes, idents) {
        const quoted = [];
        for (const node of nodes) {
            const one = quoteExpression(node, idents);
            if (one instanceof QuoteError)
                return one;
            quoted.push(one);
        }
        return quoted;
    }
    // (a, b) => a + b   →   ((a: ExParam, b: ExParam) => ["=>", [a, b], ["+", a, b]])(["p", "a"], ["p", "b"])
    function quoteLambda(parameters, body, idents, initialThis, errorNode) {
        const names = [];
        if (initialThis)
            names.push("_this");
        for (const parameter of parameters) {
            if (parameter.dotDotDotToken != null)
                return new QuoteError(parameter, "Unable to quote ...");
            if (!ast.isIdentifier(parameter.name))
                return new QuoteError(parameter, "Unable to quote " + SyntaxKind[errorNode.kind]);
            names.push(parameter.name.text);
        }
        if (ast.isBlock(body))
            return new QuoteError(body, "Unable to quote expression blocks");
        const quotedBody = quoteExpression(body, [...idents, ...names]);
        if (quotedBody instanceof QuoteError)
            return quotedBody;
        const lambda = `(${names.map(n => n + ": ExParam").join(", ")}) => ${list(['"=>"', list(names), quotedBody])}`;
        return `(${lambda})(${names.map(n => list(['"p"', JSON.stringify(n)])).join(", ")})`;
    }
    function quoteExpression(node, idents, initialThis) {
        if (ast.isBinaryExpression(node)) {
            const literal = BINARY_OPERATORS.get(node.operatorToken.kind);
            if (literal == null)
                return new QuoteError(node, "Unable to quote binary operator " + raw(node.operatorToken));
            const left = quoteExpression(node.left, idents);
            if (left instanceof QuoteError)
                return left;
            const right = quoteExpression(node.right, idents);
            if (right instanceof QuoteError)
                return right;
            return list([JSON.stringify(literal), left, right]);
        }
        if (ast.isPostfixUnaryExpression(node))
            return new QuoteError(node, "Unable to quote postfix unary operator " + ast.tokenToString(node.operator));
        if (ast.isPrefixUnaryExpression(node)) {
            const literal = PREFIX_OPERATORS.get(node.operator);
            if (literal == null)
                return new QuoteError(node, "Unable to quote postfix unary operator " + ast.tokenToString(node.operator));
            const operand = quoteExpression(node.operand, idents);
            if (operand instanceof QuoteError)
                return operand;
            return list([JSON.stringify(literal), operand]);
        }
        if (ast.isParenthesizedExpression(node))
            return quoteExpression(node.expression, idents, initialThis);
        // `x!` non-null assertion — type-only, no runtime/SQL meaning → transparent.
        if (ast.isNonNullExpression(node))
            return quoteExpression(node.expression, idents, initialThis);
        // `x as T` (and the `<T>x` assertion form) → ["as", inner, "<TypeName>"].
        if (ast.isAsExpression(node) || ast.isTypeAssertion(node)) {
            const inner = quoteExpression(node.expression, idents, initialThis);
            if (inner instanceof QuoteError)
                return inner;
            const typeName = typeNodeName(node.type);
            if (typeName == null)
                return new QuoteError(node, "Unable to quote cast to " + SyntaxKind[node.type.kind]);
            return list(['"as"', inner, JSON.stringify(typeName)]);
        }
        if (ast.isConditionalExpression(node)) {
            const parts = quoteAll([node.condition, node.whenTrue, node.whenFalse], idents);
            return parts instanceof QuoteError ? parts : list(['"?:"', ...parts]);
        }
        if (ast.isStringLiteral(node) || ast.isNumericLiteral(node) || ast.isBigIntLiteral(node) ||
            node.kind == SyntaxKind.TrueKeyword || node.kind == SyntaxKind.FalseKeyword ||
            node.kind == SyntaxKind.NullKeyword || node.kind == SyntaxKind.UndefinedKeyword)
            return list(['"c"', raw(node)]);
        if (ast.isPropertyAccessExpression(node)) {
            const expression = quoteExpression(node.expression, idents);
            if (expression instanceof QuoteError)
                return expression;
            if (ast.isPrivateIdentifier(node.name))
                return new QuoteError(node, "Unable to quote private identifier " + node.name.text);
            return list([node.questionDotToken ? '"?."' : '"."', expression, JSON.stringify(node.name.text)]);
        }
        // `obj[index]` computed element access → ["[i]", obj, index].
        if (ast.isElementAccessExpression(node)) {
            if (node.questionDotToken)
                return new QuoteError(node, "Unable to quote optional element access obj?.[i]");
            const parts = quoteAll([node.expression, node.argumentExpression], idents);
            return parts instanceof QuoteError ? parts : list(['"[i]"', ...parts]);
        }
        if (ast.isCallExpression(node)) {
            // A `q(lambda)` inside a quoted expression is that lambda: part of the same tree.
            const inner = quotedLambdaOf(node);
            if (inner != undefined)
                return quoteExpression(inner, idents);
            const expression = quoteExpression(node.expression, idents);
            if (expression instanceof QuoteError)
                return expression;
            const args = quoteAll(node.arguments, idents);
            return args instanceof QuoteError ? args : list(['"()"', expression, list(args)]);
        }
        if (ast.isNewExpression(node)) {
            const args = quoteAll(node.arguments ?? [], idents);
            if (args instanceof QuoteError)
                return args;
            // ExNew is ["new", <constructor value>, [args]] — the second element is the live constructor
            // reference (fromQuoted uses it directly as `new q[1](...)`), NOT a quoted sub-expression.
            return list(['"new"', raw(node.expression), list(args)]);
        }
        if (ast.isArrayLiteralExpression(node)) {
            const elements = quoteAll(node.elements, idents);
            return elements instanceof QuoteError ? elements : list(['"[]"', list(elements)]);
        }
        if (ast.isObjectLiteralExpression(node)) {
            const properties = [];
            for (const property of node.properties) {
                if (ast.isShorthandPropertyAssignment(property)) {
                    const value = quoteExpression(property.name, idents);
                    if (value instanceof QuoteError)
                        return value;
                    properties.push(raw(property.name) + ": " + value);
                }
                else if (ast.isPropertyAssignment(property)) {
                    const value = quoteExpression(property.initializer, idents);
                    if (value instanceof QuoteError)
                        return value;
                    properties.push(raw(property.name) + ": " + value);
                }
                else
                    return new QuoteError(property, "Unable to quote " + SyntaxKind[node.kind]);
            }
            return list(['"{}"', properties.length == 0 ? "{}" : "{ " + properties.join(", ") + " }"]);
        }
        if (ast.isIdentifier(node))
            return idents.indexOf(node.text) == -1 ? list(['"c"', node.text]) : node.text;
        if (node.kind == SyntaxKind.ThisKeyword)
            return idents.indexOf("_this") == -1 ? list(['"c"', "this"]) : "_this";
        if (ast.isArrowFunction(node))
            return quoteLambda(node.parameters, node.body, idents, initialThis, node);
        // `text` with no substitutions → a plain string constant.
        if (ast.isNoSubstitutionTemplateLiteral(node))
            return list(['"c"', JSON.stringify(node.text)]);
        // `head${e0}lit0${e1}lit1` → left-folded string concatenation, skipping empty literal chunks.
        if (ast.isTemplateExpression(node)) {
            const constant = (value) => list(['"c"', JSON.stringify(value)]);
            const concat = (left, right) => list(['"+"', left, right]);
            let accumulated = constant(node.head.text);
            for (const span of node.templateSpans) {
                const part = quoteExpression(span.expression, idents);
                if (part instanceof QuoteError)
                    return part;
                accumulated = concat(accumulated, part);
                if (span.literal.text !== "")
                    accumulated = concat(accumulated, constant(span.literal.text));
            }
            return accumulated;
        }
        return new QuoteError(node, "Unable to quote " + SyntaxKind[node.kind]);
    }
    function reportQuoteError(error) {
        addError(error.node, error.message);
    }
    // ---- withQuoted / @quoted ---------------------------------------------------------------------------------
    // The author writing the expression OUT, because the body diverges from it: SQL is null-tolerant and
    // JavaScript arithmetic is not, so an in-memory implementation often needs guards the translated formula
    // must not carry. `@quoted(<lambda>)` and `withQuoted(fn, <lambda>)` are the two places it can appear.
    //
    // A FUNCTION EXPRESSION, or an arrow WITH parameters. The zero-parameter arrow is deliberately excluded:
    // it is the shape this rewrite emits (`() => <ExLambda>`), so admitting it would make the pass
    // non-idempotent. Write `function () { … }` for the rare expression over constants alone.
    function isExplicitQuotedLambda(node) {
        return ast.isFunctionExpression(node) || (ast.isArrowFunction(node) && node.parameters.length > 0);
    }
    function isQuotedDecoratorNoArgs(modifier) {
        return ast.isDecorator(modifier) && ((ast.isCallExpression(modifier.expression) && ast.isIdentifier(modifier.expression.expression) && modifier.expression.expression.text == "quoted" && modifier.expression.arguments.length == 0) ||
            (ast.isIdentifier(modifier.expression) && modifier.expression.text == "quoted"));
    }
    // The lambda of a `@quoted(<lambda>)` decorator, or undefined for the bare form / the emitted thunk.
    function quotedDecoratorLambda(modifier) {
        if (!ast.isDecorator(modifier))
            return undefined;
        if (!ast.isCallExpression(modifier.expression))
            return undefined;
        if (!ast.isIdentifier(modifier.expression.expression) || modifier.expression.expression.text != "quoted")
            return undefined;
        if (modifier.expression.arguments.length != 1)
            return undefined;
        const first = modifier.expression.arguments[0];
        return isExplicitQuotedLambda(first) ? first : undefined;
    }
    function hasThisReference(node) {
        let found = false;
        const walk = (n) => {
            if (found)
                return;
            if (ast.isThisTypeNode(n) || n.kind == SyntaxKind.ThisKeyword) {
                found = true;
                return;
            }
            n.forEachChild(walk);
        };
        walk(node);
        return found;
    }
    // The `() => <ExLambda>` thunk for the lambda a `withQuoted(...)` / `@quoted(...)` was handed, or undefined
    // when it could not be quoted (the error is already reported).
    //
    // Two shapes, and the second is the one that matters for a member of a class: an ARROW cannot declare a
    // `this` parameter, so an expression written in terms of `this` has to be a function expression with a
    // block body of exactly one `return`. `what` only names the caller in the diagnostics.
    function quoteLambdaArgument(first, what) {
        if (ast.isArrowFunction(first)) {
            const quote = quoteExpression(first, []);
            if (quote instanceof QuoteError) {
                reportQuoteError(quote);
                return undefined;
            }
            return "() => " + quote;
        }
        if (!ast.isFunctionExpression(first)) {
            addError(first, what + " expects a lambda or function expression");
            return undefined;
        }
        const statements = first.body.statements;
        const returnStatements = statements.filter(s => ast.isReturnStatement(s));
        if (statements.length != 1 || returnStatements.length != 1 || returnStatements[0].expression == null) {
            addError(first.body, what + " function expression must have exactly one return statement");
            return undefined;
        }
        const isThis = (p) => ast.isIdentifier(p.name) && p.name.text == "this";
        const thisParams = first.parameters.filter(isThis);
        if (thisParams.length > 1) {
            addError(first, what + " function expression can declare at most one this parameter");
            return undefined;
        }
        const declaredThis = thisParams.length == 1;
        if (hasThisReference(first.body) && !declaredThis) {
            addError(first, what + " function expression uses this but does not declare a this parameter");
            return undefined;
        }
        const quote = quoteLambda(first.parameters.filter(p => !isThis(p)), returnStatements[0].expression, [], declaredThis, first);
        if (quote instanceof QuoteError) {
            reportQuoteError(quote);
            return undefined;
        }
        return "() => " + quote;
    }
    // `withQuoted(fn)` quotes fn itself; `withQuoted(fn, <lambda>)` quotes the LAMBDA instead and leaves fn
    // alone — the prototype-member counterpart of `@quoted(<lambda>)`. Either way what is written is the
    // `() => <ExLambda>` thunk in the second argument, so the runtime `withQuoted` is unchanged.
    function rewriteWithQuotedCall(node) {
        const explicit = node.arguments.length == 2 && isExplicitQuotedLambda(node.arguments[1]);
        if (!explicit && node.arguments.length != 1)
            return;
        const first = node.arguments[0];
        const thunk = quoteLambdaArgument(explicit ? node.arguments[1] : first, "withQuoted");
        if (thunk == undefined)
            return;
        if (explicit)
            replace(startOf(node.arguments[1]), node.arguments[1].end, thunk);
        else
            replace(first.end, node.end, ", " + thunk + afterArgument(node, first) + ")");
    }
    function rewriteQuotedMethod(node) {
        const modifiers = node.modifiers ?? [];
        const explicit = modifiers.map(quotedDecoratorLambda).find(l => l != undefined);
        const bare = modifiers.some(isQuotedDecoratorNoArgs);
        if (!bare && explicit == undefined)
            return;
        // `@quoted(<lambda>)` says the expression outright, so the BODY is free to diverge from it. `@quoted`
        // bare quotes the body, and then the body has to BE the expression (one return statement).
        let thunk;
        if (explicit != undefined) {
            thunk = quoteLambdaArgument(explicit, "@quoted");
            if (thunk == undefined)
                return;
        }
        else {
            const statements = node.body == null || !ast.isBlock(node.body) ? [] : node.body.statements;
            const returned = statements.length == 1 && ast.isReturnStatement(statements[0]) ? statements[0].expression : undefined;
            if (returned == null) {
                addError(node, "@quoted methods must have exactly one return statement");
                return;
            }
            const isStatic = modifiers.some(m => m.kind == SyntaxKind.StaticKeyword);
            const quote = quoteLambda(node.parameters, returned, [], !isStatic, node);
            if (quote instanceof QuoteError) {
                reportQuoteError(quote);
                return;
            }
            thunk = "() => " + quote;
        }
        for (const modifier of modifiers) {
            if (!ast.isDecorator(modifier))
                continue;
            const expression = modifier.expression;
            if (ast.isIdentifier(expression) && expression.text == "quoted")
                insert(expression.end, "(" + thunk + ")");
            else if (ast.isCallExpression(expression) && ast.isIdentifier(expression.expression) && expression.expression.text == "quoted") {
                if (expression.arguments.length == 0)
                    insert(expression.end - 1, thunk);
                else if (quotedDecoratorLambda(modifier) != undefined)
                    replace(startOf(expression.arguments[0]), expression.arguments[0].end, thunk);
            }
        }
    }
    // ---- msg() / init() / register*() -------------------------------------------------------------------------
    function calls(node, name) {
        return ast.isIdentifier(node.expression) && node.expression.text === name;
    }
    function isMsgCall(node) {
        return calls(node, "msg") && (node.arguments.length === 0 || (node.arguments.length === 1 && ast.isStringLiteral(node.arguments[0])));
    }
    // A developer `init()` / `init({ … })` (the symbol-declaration marker). An already-augmented
    // `init(SymbolClass, "key", …)` (first arg an identifier) is left untouched.
    function isInitCall(node) {
        return calls(node, "init") && (node.arguments.length === 0 || (node.arguments.length === 1 && ast.isObjectLiteralExpression(node.arguments[0])));
    }
    function appendArguments(call, args) {
        const last = call.arguments.at(-1);
        if (last == undefined)
            insert(call.end - 1, args.join(", "));
        else
            insert(last.end, ", " + args.join(", "));
    }
    function cleanTypeName(name) {
        return ast.isQualifiedName(name) ? cleanTypeName(name.right) :
            ast.isIdentifier(name) ? name.text :
                undefined;
    }
    // The Symbol class an `init()` instantiates, from the NAME of its declared type: one of the refining
    // interfaces above, or a type named `…Symbol`, which is taken to be the class itself. null otherwise.
    function deriveSymbolClassName(typeNode) {
        if (!ast.isTypeReferenceNode(typeNode))
            return null;
        const name = cleanTypeName(typeNode.typeName);
        if (name == null)
            return null;
        return SYMBOL_CLASS_OF[name] ?? (name.endsWith("Symbol") ? name : null);
    }
    const imports = sourceFile.statements.filter(ast.isImportDeclaration);
    const isTypeOnly = (declaration) => declaration.importClause?.phaseModifier == SyntaxKind.TypeKeyword;
    const specifierOf = (declaration) => ast.isStringLiteral(declaration.moduleSpecifier) ? declaration.moduleSpecifier.text : undefined;
    const namedOf = (declaration) => {
        const bindings = declaration.importClause?.namedBindings;
        return bindings != undefined && ast.isNamedImports(bindings) ? bindings : undefined;
    };
    // How `name` is imported in the file: a named, default or namespace import.
    function findImport(name) {
        for (const statement of imports) {
            const spec = specifierOf(statement);
            const clause = statement.importClause;
            if (spec == undefined || clause == null)
                continue;
            if (clause.name?.text === name)
                return { spec, typeOnly: isTypeOnly(statement) };
            const bindings = clause.namedBindings;
            if (bindings == null)
                continue;
            if (ast.isNamespaceImport(bindings)) {
                if (bindings.name.text === name)
                    return { spec, typeOnly: isTypeOnly(statement) };
                continue;
            }
            const element = bindings.elements.find(e => e.name.text === name);
            if (element != null)
                return { spec, typeOnly: isTypeOnly(statement) || element.isTypeOnly };
        }
        return undefined;
    }
    // The module specifier the declared Symbol type was imported from, e.g. "@altea/altea/data/operations".
    function symbolModuleSpecifier(typeNode) {
        if (!ast.isTypeReferenceNode(typeNode))
            return null;
        let target = typeNode.typeName;
        while (ast.isQualifiedName(target))
            target = target.left;
        return ast.isIdentifier(target) ? findImport(target.text)?.spec ?? null : null;
    }
    // ---- @field -----------------------------------------------------------------------------------------------
    function isFieldDecorator(modifier) {
        if (!ast.isDecorator(modifier))
            return false;
        if (ast.isIdentifier(modifier.expression) && modifier.expression.text == "field")
            return true;
        if (ast.isCallExpression(modifier.expression) && calls(modifier.expression, "field")) {
            const args = modifier.expression.arguments;
            return !(args.length === 1 && args[0].kind === SyntaxKind.FalseKeyword);
        }
        return false;
    }
    function isFieldFalseDecorator(modifier) {
        if (!ast.isDecorator(modifier) || !ast.isCallExpression(modifier.expression) || !calls(modifier.expression, "field"))
            return false;
        const args = modifier.expression.arguments;
        return args.length === 1 && args[0].kind === SyntaxKind.FalseKeyword;
    }
    // The name of each decorator on the class, bare (`@part`) or called (`@entity(...)`) alike.
    function decoratorNames(node) {
        const names = [];
        for (const modifier of node.modifiers ?? []) {
            if (!ast.isDecorator(modifier))
                continue;
            const expression = modifier.expression;
            if (ast.isIdentifier(expression))
                names.push(expression.text);
            else if (ast.isCallExpression(expression) && ast.isIdentifier(expression.expression))
                names.push(expression.expression.text);
        }
        return names;
    }
    // @reflect, @entity and @part are three spellings of ONE registration. A class carrying two of them says
    // the same thing twice, and the pair invites the reading that one of them contributes something the
    // others do not. Exactly one, then.
    function assertSingleReflectionDecorator(node) {
        const found = decoratorNames(node).filter(n => FIELD_INJECTING_DECORATORS.has(n));
        if (found.length < 2)
            return;
        const names = found.map(n => `@${n}`);
        throw new Error(`${fileName}: class ${node.name?.text ?? "(anonymous)"} carries ` +
            `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}. @reflect, @entity and @part are three ` +
            `spellings of the same registration — a class declares exactly ONE: @entity or @part for a persistent ` +
            `entity, @reflect for a class that is reflected but not persisted (the abstract Entity base, models, DTOs, views).`);
    }
    // Whether `name` is declared in an enclosing scope of the file, and as what: true for a class or a
    // non-const enum (a runtime value), false for an interface, a type alias, a const enum or a type
    // parameter, undefined when no enclosing scope declares it.
    function declaredAsValue(name) {
        for (let scope = name.parent; scope != null; scope = scope.parent) {
            const typeParameters = scope.typeParameters;
            if (typeParameters?.some(p => p.name.text === name.text))
                return false;
            if (!ast.isSourceFile(scope) && !ast.isBlock(scope) && !ast.isModuleBlock(scope))
                continue;
            let asType = false;
            for (const statement of scope.statements) {
                if (ast.isClassDeclaration(statement) && statement.name?.text === name.text)
                    return true;
                if (ast.isEnumDeclaration(statement) && statement.name.text === name.text)
                    return !(statement.modifiers?.some(m => m.kind === SyntaxKind.ConstKeyword) ?? false);
                if ((ast.isInterfaceDeclaration(statement) || ast.isTypeAliasDeclaration(statement)) && statement.name.text === name.text)
                    asType = true;
            }
            if (asType)
                return false;
        }
        return undefined;
    }
    // True when a type-reference identifier names a runtime value, something a `() => X` thunk can
    // reference: a class or enum declared in the file, or a name imported without `type`. This leans on
    // verbatimModuleSyntax, under which an import without `type` cannot name an interface or a type alias.
    function resolvesToValue(name) {
        const declared = declaredAsValue(name);
        if (declared != null)
            return declared;
        const imported = findImport(name.text);
        return imported != null && !imported.typeOnly;
    }
    function extractNull(node) {
        if (!ast.isUnionTypeNode(node))
            return null;
        const isNull = (t) => ast.isLiteralTypeNode(t) && t.literal.kind == SyntaxKind.NullKeyword;
        if (!node.types.some(isNull))
            return null;
        const other = node.types.filter(t => !isNull(t));
        return other.length == 1 ? other[0] : null;
    }
    // The runtime *name* of a type node: built-in keywords map to their wrapper constructor name; a type
    // reference uses its (rightmost) identifier, e.g. `Temporal.PlainDate` → "PlainDate".
    function typeNameOf(node) {
        if (node.kind == SyntaxKind.BooleanKeyword)
            return "Boolean";
        if (node.kind == SyntaxKind.NumberKeyword)
            return "Number";
        if (node.kind == SyntaxKind.StringKeyword)
            return "String";
        if (node.kind == SyntaxKind.BigIntKeyword)
            return "BigInt";
        if (ast.isTypeReferenceNode(node)) {
            const name = cleanTypeName(node.typeName) ?? null;
            // A binary field is a `Uint8Array` (a Node `Buffer` is one) → the "Blob" value type.
            if (name === "Uint8Array" || name === "Buffer")
                return "Blob";
            return name;
        }
        return null;
    }
    function resolvePrimitiveAlias(node) {
        const name = node.typeName;
        const constructorName = PRIMITIVE_ALIASES[name.text];
        return constructorName == null || declaredAsValue(name) === true ? null : { constructorName, aliasName: name.text };
    }
    // Resolves the element/inner type to its runtime *name* plus container/nullable metadata.
    // insideContainer=true: a | null on this node sets nullable on the result.
    function resolveElementType(typeNode, insideContainer) {
        // (T | null)[] has elementType = ParenthesizedTypeNode — unwrap before processing
        let type = typeNode;
        while (ast.isParenthesizedTypeNode(type))
            type = type.type;
        let elementNullable;
        const stripped = extractNull(type);
        if (stripped) {
            type = stripped;
            while (ast.isParenthesizedTypeNode(type))
                type = type.type;
            if (!ast.isArrayTypeNode(type))
                elementNullable = true;
        }
        // T[] — array shorthand. Preserves an inner `lite` flag (Lite<T>[]).
        if (ast.isArrayTypeNode(type)) {
            const inner = resolveElementType(type.elementType, true);
            return inner == null ? null : { ...inner, array: true };
        }
        // Generic<T> with exactly one type arg: only Lite<T> and Array<T> are recognized containers.
        if (ast.isTypeReferenceNode(type) && type.typeArguments?.length == 1 && ast.isIdentifier(type.typeName)) {
            const outerName = type.typeName.text;
            if (outerName === "Lite" || outerName === "Array") {
                const inner = resolveElementType(type.typeArguments[0], true);
                if (inner == null)
                    return null;
                const flag = outerName === "Lite" ? { lite: true } : { array: true };
                return { ...inner, ...flag, nullable: elementNullable ?? inner.nullable };
            }
        }
        if (ast.isTypeReferenceNode(type) && !type.typeArguments?.length && ast.isIdentifier(type.typeName)) {
            // Primitive alias: type int = number  →  @field({ typeName: "Number", subTypeName: "int" })
            const alias = resolvePrimitiveAlias(type);
            if (alias != null)
                return { typeName: alias.constructorName, subTypeName: alias.aliasName, nullable: elementNullable };
        }
        const typeName = typeNameOf(type);
        if (typeName == null)
            return null;
        const result = { typeName, nullable: elementNullable };
        // Entity/embedded class reference (a runtime value that isn't a by-name value type) → a `() => X`
        // thunk. Interfaces (@implementedBy targets), Date, Decimal, Temporal.* and keywords stay name-only.
        if (ast.isTypeReferenceNode(type) && ast.isIdentifier(type.typeName)
            && !VALUE_TYPE_NAMES.has(typeName) && resolvesToValue(type.typeName))
            result.thunkName = type.typeName.text;
        return result;
    }
    // The argument of @field for a type annotation:
    //      { type: () => Person, array: true }                          for Person[]
    //      { type: () => Person, lite: true }                           for Lite<Person>
    //      { typeName: "Number", subTypeName: "int", nullable: true, array: true }   for (int | null)[]
    // The container is described by boolean flags rather than a runtime reference to `Lite` / `Array`.
    function fieldArgument(typeNode) {
        const resolved = resolveElementType(typeNode, false);
        if (resolved == null)
            return null;
        const properties = [];
        // A value reference (entity/embedded class or enum): a lazy `type` thunk and NOT `typeName`. The thunk
        // makes the module graph mirror the entity reference graph and survives renames and load order.
        properties.push(resolved.thunkName != null ? `type: () => ${resolved.thunkName}` : `typeName: ${JSON.stringify(resolved.typeName)}`);
        if (resolved.subTypeName != null)
            properties.push(`subTypeName: ${JSON.stringify(resolved.subTypeName)}`);
        if (resolved.nullable === true)
            properties.push("nullable: true");
        if (resolved.lite === true)
            properties.push("lite: true");
        if (resolved.array === true)
            properties.push("array: true");
        return "{ " + properties.join(", ") + " }";
    }
    let needsFieldImport = false;
    const referencedEnumNames = new Set();
    // Gives @field its argument where it was written bare: `@field` or `@field()`.
    function completeFieldDecorators(node) {
        if (node.type == undefined || !(node.modifiers?.some(isFieldDecorator) ?? false))
            return;
        const argument = fieldArgument(node.type);
        if (argument == null) {
            addError(node.type, "Unable to take make run-time reference for @field");
            return;
        }
        for (const modifier of node.modifiers) {
            if (!ast.isDecorator(modifier))
                continue;
            const expression = modifier.expression;
            if (ast.isIdentifier(expression) && expression.text == "field")
                insert(expression.end, "(" + argument + ")");
            else if (ast.isCallExpression(expression) && calls(expression, "field") && expression.arguments.length == 0)
                insert(expression.end - 1, argument);
        }
    }
    // Adds @field to the properties of a reflected class that do not carry one.
    function injectMissingFieldDecorators(node) {
        for (const member of node.members) {
            if (!ast.isPropertyDeclaration(member) || (member.modifiers?.some(m => m.kind === SyntaxKind.StaticKeyword) ?? false))
                continue;
            // Enum types referenced by this reflected class (whether the @field is injected below or already
            // explicit), so same-file enums auto-register.
            const resolved = member.type == undefined ? null : resolveElementType(member.type, false);
            if (resolved?.thunkName != null)
                referencedEnumNames.add(resolved.thunkName);
            const hasField = member.modifiers?.some(m => isFieldDecorator(m) || isFieldFalseDecorator(m)) ?? false;
            // Only @field / @field(false) suppress auto-injection. @column(false) does NOT — a non-mapped field
            // still gets reflection type metadata (client-side UI controls, JSON).
            if (hasField || member.type == undefined)
                continue;
            const argument = fieldArgument(member.type);
            if (argument == null) {
                addError(member.type, "Unable to make run-time reference for auto-injected @field");
                continue;
            }
            needsFieldImport = true;
            insert(startOf(member), "@field(" + argument + ") ");
            // Auto-seed collection fields. A reflected `x: T[]` with NO initializer compiles (under ES2022
            // class-field semantics) to `x = undefined`, so a freshly `new`'d entity carries an undefined
            // collection. Write `= []` instead — but ONLY when the field declares no initializer of its own.
            //
            // Auto-seed a non-nullable `boolean` the same way: a checkbox cannot render `undefined` any
            // differently from `false`, so a new entity showed unchecked boxes and then failed its OWN implicit
            // NotNull validation on a value the user could not see was missing. `boolean | null` and `boolean?`
            // are left alone: there the third state is declared.
            if (member.initializer == undefined) {
                if (resolved?.array === true)
                    insert(member.type.end, " = []");
                else if (resolved?.typeName === "Boolean" && resolved.nullable !== true && member.postfixToken?.kind != SyntaxKind.QuestionToken)
                    insert(member.type.end, " = false");
            }
        }
    }
    // ---- The walk ---------------------------------------------------------------------------------------------
    const sourceLocation = resolveSourceLocation(fileName);
    // Source names of top-level @reflect/@entity classes; each gets an explicit registerType(Class, "Class")
    // appended so name-based type resolution survives bundling.
    const registerNames = [];
    // Module-level const objects whose msg() members were rewritten; each gets a registerObject.
    const registerObjectNames = [];
    // Set when __fileInfo is referenced, so it is declared even when there are no appended registrations.
    let usedFileInfo = false;
    const declaredEnumNames = new Set();
    // Concrete Symbol classes referenced by init() calls → the module they come from. A value import is
    // written for each, because the declared symbol TYPE imports are erased.
    const symbolClassImports = new Map();
    let quotedDepth = 0;
    let msgModuleName = null;
    let msgMemberName = null;
    // The declared type of the current namespace member (the `ExecuteSymbol<UserEntity>` on
    // `export const Save = init()`), from which an init()'s symbol class is derived.
    let msgMemberType = null;
    const visitChildren = (node) => { node.forEachChild(visit); };
    function visit(node) {
        if (ast.isEnumDeclaration(node) && ast.isSourceFile(node.parent))
            declaredEnumNames.add(node.name.text);
        // Module name for msg(): module-level `const X = { ... }`.
        if (ast.isVariableDeclaration(node) &&
            ast.isIdentifier(node.name) &&
            node.initializer && ast.isObjectLiteralExpression(node.initializer) &&
            ast.isVariableDeclarationList(node.parent) &&
            (node.parent.flags & NodeFlags.Const) !== 0 &&
            ast.isVariableStatement(node.parent.parent) &&
            ast.isSourceFile(node.parent.parent.parent)) {
            const previous = msgModuleName;
            msgModuleName = node.name.text;
            visitChildren(node);
            msgModuleName = previous;
            return;
        }
        // Container name for msg()/init() inside a top-level `export namespace X { ... }` — the declaration
        // shape used for symbol containers (XOperation, XTypeCondition) and message containers.
        if (ast.isModuleDeclaration(node) &&
            ast.isIdentifier(node.name) &&
            node.body != null && ast.isModuleBlock(node.body) &&
            ast.isSourceFile(node.parent)) {
            const previous = msgModuleName;
            msgModuleName = node.name.text;
            visitChildren(node);
            msgModuleName = previous;
            return;
        }
        // Member name/type inside a namespace: each `export const Y: <Type> = <call>` supplies the member half
        // of the key (Y) and, for init(), the declared type used to derive the symbol class.
        if (ast.isVariableDeclaration(node) &&
            msgModuleName != null &&
            ast.isIdentifier(node.name) &&
            node.initializer && ast.isCallExpression(node.initializer)) {
            const previousName = msgMemberName;
            const previousType = msgMemberType;
            msgMemberName = node.name.text;
            msgMemberType = node.type ?? null;
            visitChildren(node);
            msgMemberName = previousName;
            msgMemberType = previousType;
            return;
        }
        // Member name for msg(): property keys inside the object.
        if (ast.isPropertyAssignment(node) && msgModuleName != null) {
            const key = ast.isIdentifier(node.name) || ast.isStringLiteral(node.name) ? node.name.text : null;
            if (key != null) {
                const previous = msgMemberName;
                msgMemberName = key;
                visitChildren(node);
                msgMemberName = previous;
                return;
            }
        }
        if (ast.isCallExpression(node) && isQuoteCall(node)) {
            const lambda = quotedLambdaOf(node);
            if (lambda == undefined) {
                addError(node, "q(...) takes one lambda written in place, q(a => a.name): a variable, a function or any other expression has no source to quote");
                visitChildren(node);
                return;
            }
            quotedDepth++;
            visitChildren(lambda);
            quotedDepth--;
            // Inside another quoted lambda it is part of that lambda's tree, and one that cannot be quoted stays
            // a plain lambda: either way the `q(` and its `)` go.
            let quote;
            if (quotedDepth == 0) {
                const quoted = quoteExpression(lambda, []);
                if (quoted instanceof QuoteError)
                    reportQuoteError(quoted);
                else
                    quote = quoted;
            }
            edits.push({ start: startOf(node), end: openParenEnd(node), text: quote == undefined ? "" : "Object.assign(", order: edits.length });
            edits.push({
                start: lambda.end, end: node.end, order: edits.length,
                text: quote == undefined ? afterArgument(node, lambda) : `, { __quoted: () => ${quote} }` + afterArgument(node, lambda) + ")",
            });
            return;
        }
        if (ast.isCallExpression(node)) {
            visitChildren(node);
            if (calls(node, "withQuoted"))
                rewriteWithQuotedCall(node);
            if (isMsgCall(node) && msgModuleName != null && msgMemberName != null) {
                // A msg() container const: remember it so it gets registerObject'd.
                if (!registerObjectNames.includes(msgModuleName))
                    registerObjectNames.push(msgModuleName);
                appendArguments(node, [...(node.arguments.length == 0 ? ["undefined"] : []), JSON.stringify(msgMemberName), JSON.stringify(msgModuleName)]);
                return;
            }
            if (isInitCall(node) && msgModuleName != null && msgMemberName != null) {
                // A symbol container const `= init()`: `init(<SymbolClass>, "<Container.member>", __fileInfo)`, and
                // `init({ … })` → `init(<SymbolClass>, "<key>", __fileInfo, { … })`. The class is passed as a value,
                // so init just `new`s it. When the file has no resolvable package the __fileInfo argument is left
                // out, and `undefined` holds its slot if options follow.
                const symbolClass = msgMemberType != null ? deriveSymbolClassName(msgMemberType) : null;
                if (symbolClass == null) {
                    addError(node, "init() must be assigned to a Symbol-typed `export const` inside a namespace, e.g. `export const Save: ExecuteSymbol<E> = init();`");
                    return;
                }
                const spec = symbolModuleSpecifier(msgMemberType);
                if (spec != null)
                    symbolClassImports.set(symbolClass, spec);
                const hasOptions = node.arguments.length == 1;
                const args = [symbolClass, JSON.stringify(`${msgModuleName}.${msgMemberName}`)];
                if (sourceLocation != null) {
                    usedFileInfo = true;
                    args.push(FILE_INFO_LOCAL);
                }
                else if (hasOptions)
                    args.push("undefined");
                insert(openParenEnd(node), args.join(", ") + (hasOptions ? ", " : ""));
                return;
            }
            // setDefaultCulture("en") / setDefaultDatabaseSchema("dbo") get the per-file __fileInfo, so the
            // runtime knows the package and source directory the default was declared in.
            if (ast.isIdentifier(node.expression) && DEFAULT_SCOPE_CALLS.has(node.expression.text)) {
                if (node.arguments.length === 1 && sourceLocation != null) {
                    usedFileInfo = true;
                    appendArguments(node, [FILE_INFO_LOCAL]);
                }
                return;
            }
            // A hand-written registerEnum(X) / registerObject(X) gets the bundler-proof name literal and the
            // __fileInfo. A call that already carries more arguments is left untouched.
            if (ast.isIdentifier(node.expression) && LOCATION_REGISTRATION_CALLS.has(node.expression.text)
                && node.arguments.length === 1 && ast.isIdentifier(node.arguments[0])) {
                const args = [JSON.stringify(node.arguments[0].text)];
                if (sourceLocation != null) {
                    usedFileInfo = true;
                    args.push(FILE_INFO_LOCAL);
                }
                appendArguments(node, args);
            }
            return;
        }
        if (ast.isMethodDeclaration(node)) {
            // The method that RUNS keeps its body rewritten like any other code; the quoted form is read from
            // the same body, where a `q(lambda)` counts as the lambda.
            visitChildren(node);
            rewriteQuotedMethod(node);
            return;
        }
        if (ast.isClassDeclaration(node)) {
            assertSingleReflectionDecorator(node);
            visitChildren(node);
            if (!decoratorNames(node).some(n => FIELD_INJECTING_DECORATORS.has(n)))
                return;
            if (node.name != null && ast.isSourceFile(node.parent))
                registerNames.push(node.name.text);
            injectMissingFieldDecorators(node);
            return;
        }
        if (ast.isPropertyDeclaration(node)) {
            visitChildren(node);
            completeFieldDecorators(node);
            return;
        }
        visitChildren(node);
    }
    visitChildren(sourceFile);
    // ---- Imports and registrations ----------------------------------------------------------------------------
    const addedNames = new Map();
    const importsName = (name) => imports.some(statement => namedOf(statement)?.elements.some(e => e.name.text === name) ?? false)
        || [...addedNames.values()].some(names => names.includes(name));
    // Adds `name` to the first import that already brings in one of `anchors`, or that comes from a module
    // whose specifier matches `moduleAnchor`. Piggybacking on an existing import means the module path never
    // has to be known here. A type-only import is skipped: it cannot carry a value binding.
    function ensureImported(name, anchors, moduleAnchor) {
        if (importsName(name))
            return true;
        for (const statement of imports) {
            const named = namedOf(statement);
            if (named == undefined || isTypeOnly(statement))
                continue;
            const spec = specifierOf(statement);
            const bySpecifier = spec != undefined && moduleAnchor.test(spec);
            if (!bySpecifier && !named.elements.some(e => anchors.has(e.name.text)))
                continue;
            addedNames.set(statement, [...(addedNames.get(statement) ?? []), name]);
            return true;
        }
        return false;
    }
    // A top-level `function field`, `declare function field` or `const field = …` in this very file, which
    // makes the injected call resolve without any import.
    function declaresOwnField() {
        return sourceFile.statements.some(statement => ast.isFunctionDeclaration(statement) ? statement.name?.text === "field" :
            ast.isVariableStatement(statement) && statement.declarationList.declarations.some(d => ast.isIdentifier(d.name) && d.name.text === "field"));
    }
    // A reflected class gets `field(...)` injected, and with no import from the reflection module there is
    // nothing to anchor on: the result would reference a binding that does not exist, and the first sign
    // would be `ReferenceError: field is not defined` when the module is loaded. Fail HERE instead, unless
    // the file declares its own `field`.
    if (needsFieldImport && !ensureImported("field", new Set(), REFLECTION_MODULE) && !declaresOwnField())
        throw new Error(`${fileName}: the quote-transformer injected field(...) but the file has no value import ` +
            `from the reflection module to anchor the 'field' import on, so the emitted JS would reference an ` +
            `undefined binding. Import 'field' from the reflection module.`);
    // Enums declared in this file AND referenced by a reflected field get an auto registerEnum; cross-file
    // enums are registered by hand.
    const autoEnumNames = [...referencedEnumNames].filter(n => declaredEnumNames.has(n));
    const hasAppends = registerNames.length > 0 || autoEnumNames.length > 0 || registerObjectNames.length > 0;
    const withFileInfo = sourceLocation != null && (hasAppends || usedFileInfo);
    if (hasAppends) {
        if (registerNames.length > 0)
            ensureImported("registerType", REFLECT_ANCHOR, REFLECTION_MODULE);
        if (autoEnumNames.length > 0)
            ensureImported("registerEnum", REFLECT_ANCHOR, REFLECTION_MODULE);
        if (registerObjectNames.length > 0)
            ensureImported("registerObject", OBJECT_ANCHOR, REFLECTION_MODULE);
    }
    for (const [statement, names] of addedNames) {
        const elements = namedOf(statement).elements;
        if (elements.length == 0)
            insert(text.indexOf("{", startOf(statement)) + 1, " " + names.join(", ") + " ");
        else
            insert(elements.at(-1).end, ", " + names.join(", "));
    }
    // A statement written ahead of `before` shares its line, and one written at the end starts a new line:
    // neither moves a line of the source.
    const statements = sourceFile.statements;
    function insertStatement(statement, before) {
        if (before != undefined)
            insert(startOf(before), statement + " ");
        else
            insert(statements.length == 0 ? text.length : statements.at(-1).end, "\n" + statement);
    }
    // `const __fileInfo = { packageName: "@pkg", fileName: "rel/file.ts" };` right after the imports: a plain
    // object literal, passed as the last argument of register*, so the literals are not repeated per call.
    if (withFileInfo) {
        let lastImport = -1;
        statements.forEach((statement, index) => { if (ast.isImportDeclaration(statement))
            lastImport = index; });
        insertStatement(`const ${FILE_INFO_LOCAL} = { packageName: ${JSON.stringify(sourceLocation.packageName)}, fileName: ${JSON.stringify(sourceLocation.fileName)} };`, statements[lastImport + 1]);
    }
    if (hasAppends) {
        const call = (fn, name) => `${fn}(${name}, ${JSON.stringify(name)}${withFileInfo ? ", " + FILE_INFO_LOCAL : ""});`;
        insertStatement([
            ...registerNames.map(n => call("registerType", n)),
            ...autoEnumNames.map(n => call("registerEnum", n)),
            ...registerObjectNames.map(n => call("registerObject", n)),
        ].join(" "), undefined);
    }
    // `import { <Class> } from "<spec>";` for each Symbol class passed to an init(), unless a value
    // (non-type-only) binding of it from that module already exists.
    for (const [name, spec] of symbolClassImports) {
        const alreadyValue = imports.some(statement => specifierOf(statement) === spec && !isTypeOnly(statement)
            && (namedOf(statement)?.elements.some(e => e.name.text === name && !e.isTypeOnly) ?? false));
        if (!alreadyValue)
            insertStatement(`import { ${name} } from ${JSON.stringify(spec)};`, statements[0]);
    }
    edits.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
    return { edits, errors };
}
function countLineBreaks(value) {
    let count = 0;
    for (let i = 0; i < value.length; i++)
        if (value.charCodeAt(i) == 10)
            count++;
    return count;
}
//# sourceMappingURL=rewrite.js.map