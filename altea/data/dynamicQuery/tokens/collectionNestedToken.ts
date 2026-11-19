import type { PropertyRoute } from "../../propertyRoute";
import type { Implementations } from "../../implementations";
import { TypeReference } from "../../reflection";
import { QueryToken, SubTokensOptions, entityCtorOf } from "./queryToken";
import { QueryTokenMessage } from "../../dynamicQueries";

// Port of Signum's `CollectionNestedToken`: the elements of a collection as a NESTED result table, one per
// row, instead of the row multiplication `Element` does. Its own buildExpression throws — DQueryable.select
// replaces it with a correlated sub-query before anything navigates through it.
export class CollectionNestedToken extends QueryToken {
    private readonly elementType: TypeReference;

    constructor(private readonly _parent: QueryToken) {
        super();
        const et = _parent.type.elementType;
        if (et == undefined)
            throw new Error(`${_parent.fullKey()} is not a collection`);
        this.elementType = et;
    }

    override isCollectionToken(): boolean { return true; }
    override get hideInAutoExpand(): boolean { return true; }
    protected override get autoExpandInternal(): boolean { return false; }

    override hasNested(): CollectionNestedToken | undefined { return this; }
    override hasElement(): boolean { return true; }

    get parent(): QueryToken | undefined { return this._parent; }
    get key(): string { return "Nested"; }
    override toString(): string { return QueryTokenMessage.Nested.niceToString(); }

    niceName(): string {
        const ctor = this.elementType.getFunction() as { niceName?: () => string } | undefined;
        if (typeof ctor?.niceName === "function")
            return ctor.niceName();
        return QueryTokenMessage._0Of1.niceToString(this.toString(), this._parent.niceName());
    }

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

    protected subTokensOverride(options: SubTokensOptions): QueryToken[] {
        return this.subTokensBase(this.type, options, this.getImplementations());
    }
}
