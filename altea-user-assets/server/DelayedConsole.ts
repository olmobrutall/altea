// Port of Signum's DelayedConsole (Signum.UserAssets/Queries/QueryTokenSynchronizer.cs). A token sync walks
// thousands of assets and only a few need a question, so the context lines (`UserQuery: <name>`, ` Query:
// <key>`, ` Filters:`) are queued while an asset is walked and printed only when something about it is
// about to be printed. The sync runs one asset at a time, so one module-level queue is enough.

export namespace DelayedConsole {
    const toWrite: (() => void)[] = [];

    /** Queue `write` for the duration of `body`; it is dropped unprinted unless a `flush` happens inside. */
    export async function delay<T>(write: () => void, body: () => Promise<T>): Promise<T> {
        toWrite.push(write);
        try {
            return await body();
        } finally {
            const i = toWrite.indexOf(write);
            if (i >= 0)
                toWrite.splice(i, 1);
        }
    }

    /** Print every queued line, outermost first, and forget them. */
    export function flush(): void {
        for (const write of toWrite)
            write();
        toWrite.length = 0;
    }
}
