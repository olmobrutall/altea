import type { Entity } from "../../data/entity";
import type { Lite } from "../../data/lite";

// Port of the IN-MEMORY overload of Signum's `AutoCompleteUtils.Autocomplete`
// (`IEnumerable<Lite<T>>.Autocomplete(subString, count)`): the autocomplete of a collection that is already
// loaded — a module's ResetLazy cache — rather than of a table.
//
// An id typed on its own (or one of several, separated by `|`) is an exact hit and comes first; then every
// lite whose ToString contains ALL the whitespace-separated parts, case-insensitively, shortest first.
//
// altea divergence: the id comparison is by string, so no per-type primary-key parse is needed — a part
// that is not an id of the collection simply matches nothing.
export function autocompleteLites<T extends Entity>(collection: readonly Lite<T>[], subString: string, count: number): Lite<T>[] {
    const results: Lite<T>[] = [];

    for (const p of subString.split("|")) {
        const id = p.trim();
        if (id.length === 0)
            continue;

        const byId = collection.find(l => String(l.id) === id);
        if (byId != undefined && !results.includes(byId))
            results.push(byId);

        if (results.length >= count)
            return results;
    }

    const parts = subString.toLowerCase().split(/\s+/).filter(p => p.length > 0);

    const matching = collection
        .filter(l => !results.includes(l))
        .map(l => ({ lite: l, text: l.toString() ?? "" }))
        .filter(a => parts.every(p => a.text.toLowerCase().includes(p)))
        .sort((a, b) => a.text.length - b.text.length)
        .slice(0, count - results.length);

    results.push(...matching.map(a => a.lite));

    return results;
}
