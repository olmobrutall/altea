import type { PropertyRoute } from "../../propertyRoute";
import type { Implementations } from "../../implementations";
import { TypeReference } from "../../reflection";
import { QueryToken, SubTokensOptions, entityCtorOf } from "./queryToken";
import { Enum } from "../../enum";
import { registerEnum } from "../../registration";
import { QueryTokenMessage } from "../../dynamicQueries";

// Signum's `CollectionToArrayType` (DynamicQuery/Tokens/CollectionToArrayToken.cs).
export enum CollectionToArrayType {
    SeparatedByComma = "SeparatedByComma",
    SeparatedByCommaDistinct = "SeparatedByCommaDistinct",
    SeparatedByNewLine = "SeparatedByNewLine",
    SeparatedByNewLineDistinct = "SeparatedByNewLineDistinct",
}

// Registered so the member names are TRANSLATABLE — see aggregateToken.ts for why this is hand-written
// and why it creates no table. `key` keeps the raw member value; only the display side is localized.
registerEnum(CollectionToArrayType);

export function toArraySeparator(t: CollectionToArrayType): string {
    return t === CollectionToArrayType.SeparatedByNewLine || t === CollectionToArrayType.SeparatedByNewLineDistinct ? "\n" : ", ";
}
export function toArrayDistinct(t: CollectionToArrayType): boolean {
    return t === CollectionToArrayType.SeparatedByCommaDistinct || t === CollectionToArrayType.SeparatedByNewLineDistinct;
}

// Port of Signum's `CollectionToArrayToken`: collapses a collection into ONE cell holding the array of
// the navigated leaf's values (`songs.SeparatedByComma.name`), where CollectionElementToken multiplies
// rows. DQueryable builds the sub-query for every token under it (`hasToArray()`); the separator only
// applies where the array is displayed.
export class CollectionToArrayToken extends QueryToken {
    static maxToArrayValues = 100;

    private readonly elementType: TypeReference;

    constructor(private readonly _parent: QueryToken, public readonly toArrayType: CollectionToArrayType) {
        super();
        const et = _parent.type.elementType;
        if (et == undefined)
            throw new Error(`${_parent.fullKey()} is not a collection`);
        this.elementType = et;
    }

    get parent(): QueryToken | undefined { return this._parent; }
    get key(): string { return this.toArrayType; }
    override toString(): string { return Enum.niceName(CollectionToArrayType, this.toArrayType); }
    // Divergence: Signum's CollectionToArrayToken.NiceName just forwards the parent's; altea names the
    // collapse itself, built like CollectionElementToken's — QueryTokenMessage._0Of1.
    niceName(): string { return QueryTokenMessage._0Of1.niceToString(this.toString(), this._parent.toString()); }

    // Navigation uses the element type; a reference element navigates as a Lite.
    get type(): TypeReference {
        return entityCtorOf(this.elementType) != undefined
            ? Object.assign(new TypeReference(), this.elementType, { lite: true })
            : this.elementType;
    }

    get format(): string | undefined { return this._parent.format; }
    get unit(): string | undefined { return this._parent.unit; }
    getImplementations(): Implementations | undefined { return this._parent.getElementImplementations(); }
    isAllowed(): string | null { return this._parent.isAllowed(); }

    getPropertyRoute(): PropertyRoute | undefined {
        const pr = this._parent.getPropertyRoute();
        if (pr != undefined && pr.type.array)
            return pr.add("Item");
        return pr;
    }

    override hasToArray(): CollectionToArrayToken | undefined { return this; }
    override isToArray(): boolean { return true; }

    // A string-agg collapse is never auto-expanded, and hidden from a flattened list.
    protected override get autoExpandInternal(): boolean { return false; }
    override get hideInAutoExpand(): boolean { return true; }

    protected subTokensOverride(options: SubTokensOptions): QueryToken[] {
        return this.subTokensBase(this.type, options, this.getImplementations());
    }
}
