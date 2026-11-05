import type { Quoted } from "quote-transformer/quoted";
import { ModelEntity, type BaseEntity, type Type } from "./entity";
import { getOrCreateFieldInfo, getOrCreateTypeInfo } from "./reflection";
import { PropertyRoute } from "./propertyRoute";

/**
 * A ModelEntity field that MIRRORS a property of an entity — the column of a manual query's row model
 * (`AssetReportRowModel.serialNumber` is `Asset.SerialNumber`):
 *
 *     @copyMetadataFrom(AssetEntity, a => a.serialNumber)
 *     serialNumber: string;
 *
 * In altea the metadata lives on PROPERTIES, never on query columns, so the row model's property is where
 * this is said. The field then answers with the source's caption (resolved through it, so the source's
 * translation applies on both tiers), format and unit, and a query token over it is allowed only where the
 * source route is — a role that may not read `Asset.CurrentOwner` does not read it through a report either,
 * as with Signum's projected columns (their ColumnDescription takes all of this from the Meta's route).
 *
 * The lambda is a property PATH, so a field may mirror a navigation (`r => r.request.recipient`). Resolved
 * lazily, on first use: the source class may be declared after the row model, or in another module.
 *
 * Only on a ModelEntity: an entity's or an embedded's field is a property of its own, with its own route.
 */
export function copyMetadataFrom<T extends BaseEntity>(sourceType: Type<T>, selector: Quoted<(source: T) => unknown>) {
    return (target: object, propertyKey: string | symbol): void => {
        const ctor = (target as { constructor: Function }).constructor;
        if (!(ctor.prototype instanceof ModelEntity))
            throw new Error(`@copyMetadataFrom on ${ctor.name}.${String(propertyKey)}: only a ModelEntity field can mirror a property of another type.`);

        let route: PropertyRoute | undefined;
        getOrCreateFieldInfo(getOrCreateTypeInfo(target), String(propertyKey)).copiedFrom = () =>
            route ??= PropertyRoute.root(sourceType).addLambda(selector as Quoted<(val: any) => any>);
    };
}
