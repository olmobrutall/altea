import type { PropertyRoute } from "../../propertyRoute";
import { QueryTokenMessage } from "../../dynamicQueries";
import type { Implementations } from "../../implementations";
import type { TypeReference } from "../../reflection";
import { QueryToken, SubTokensOptions, TR_INT } from "./queryToken";

// Port of Signum's `CountToken`: the element count of a collection — `col.count()` (a correlated
// scalar subquery). Self-contained (no expansion needed): the parent collection token builds the
// array expression directly.
export class CountToken extends QueryToken {
    constructor(private readonly _parent: QueryToken) {
        super();
    }

    get parent(): QueryToken | undefined { return this._parent; }
    get key(): string { return "Count"; }
    // altea divergence: Signum hides Count in an auto-expanded list. A collection's Count is a real Integer
    // column (filterable, orderable), the one sibling of Element worth seeing at a glance, so it is listed
    // inline beside Element rather than only after drilling into the collection.
    override get hideInAutoExpand(): boolean { return false; }
    override toString(): string { return QueryTokenMessage.Count.niceToString(); }
    niceName(): string { return QueryTokenMessage._0Of1.niceToString(QueryTokenMessage.Count.niceToString(), this._parent.toString()); }
    get type(): TypeReference { return TR_INT; }
    get format(): string | undefined { return undefined; }
    get unit(): string | undefined { return undefined; }
    getImplementations(): Implementations | undefined { return undefined; }
    getPropertyRoute(): PropertyRoute | undefined { return undefined; }
    isAllowed(): string | null { return this._parent.isAllowed(); }

    protected subTokensOverride(_options: SubTokensOptions): QueryToken[] {
        return [];
    }
}
