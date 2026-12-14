import type { PropertyRoute } from "../../propertyRoute";
import type { Implementations } from "../../implementations";
import type { TypeReference } from "../../reflection";
import { PropertyRouteMessage } from "../../propertyRouteEntity";
import { QueryToken, SubTokensOptions, TR_STRING } from "./queryToken";

/**
 * Port of Signum's `TranslatedToken`: a `@translatable` string read in the current UI culture, falling
 * back to the stored value.
 */
export class TranslatedToken extends QueryToken {
    constructor(private readonly _parent: QueryToken) {
        super();
    }

    get parent(): QueryToken | undefined { return this._parent; }
    get key(): string { return "Translated"; }
    override toString(): string { return PropertyRouteMessage.Translated.niceToString(); }
    niceName(): string { return `${this._parent.niceName()} (${PropertyRouteMessage.Translated.niceToString()})`; }
    get type(): TypeReference { return TR_STRING; }
    get format(): string | undefined { return undefined; }
    get unit(): string | undefined { return undefined; }
    getImplementations(): Implementations | undefined { return undefined; }
    getPropertyRoute(): PropertyRoute | undefined { return this._parent.getPropertyRoute(); }
    isAllowed(): string | null { return this._parent.isAllowed(); }

    protected subTokensOverride(options: SubTokensOptions): QueryToken[] {
        return this.subTokensBase(this.type, options, undefined);
    }
}
