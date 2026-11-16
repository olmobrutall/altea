import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { isCachedType } from "@altea/altea/server/cache";
import { Connector } from "@altea/altea/server/connection/connector";
import { CacheLogic } from "../../server/CacheLogic";
import { CountryEntity, CurrencyEntity, DepartmentEntity, EmployeeEntity, OrderEntity } from "../data/shop";

// Signum's CacheGlobalLazyManager.AttachInvalidations: every type a global lazy is invalidated by is CACHED
// (`CacheLogic.TryCacheTable(sb, t); GetController(t).Invalidated += …`), and a Transactional one — which
// can only be semi-cached — is an error at startup ("is just semi cached"). `useBaseImplementation` keeps the
// local-event invalidation and caches nothing. Offline: registration needs no database.

const sb = new SchemaBuilder();
CacheLogic.start(sb);
sb.include(CountryEntity);
sb.include(CurrencyEntity);
sb.include(DepartmentEntity);
sb.include(EmployeeEntity);
sb.include(OrderEntity);

// Registering a cached table reads the dialect off the current connector; nothing is executed.
class OfflineConnector extends Connector {
    constructor() { super(sb.schema, false, 128); }
    openConnection(): Promise<any> { throw new Error("offline"); }
    closeConnection(): Promise<void> { return Promise.resolve(); }
    cleanDatabase(): Promise<void> { return Promise.resolve(); }
}
const offline = new OfflineConnector();
const register = (fn: () => unknown): unknown => Connector.withConnector(offline, fn);

describe("global lazies cache their invalidateWith types (Signum)", () => {

    test("a Master type named in invalidateWith becomes cached", () => {
        assert.equal(CacheLogic.getCacheType(CurrencyEntity), "None");
        register(() => sb.globalLazy(async () => 0, { invalidateWith: [CurrencyEntity] }));
        assert.equal(CacheLogic.getCacheType(CurrencyEntity), "Cached");
        assert.equal(register(() => isCachedType(CurrencyEntity)), true);
    });

    test("a Transactional type named in invalidateWith is refused, as Signum's GetController does", () => {
        assert.throws(() => register(() => sb.globalLazy(async () => 0, { invalidateWith: [OrderEntity] })), /OrderEntity is just semi cached/);
    });

    test("useBaseImplementation caches nothing", () => {
        assert.equal(CacheLogic.getCacheType(DepartmentEntity), "None");
        register(() => sb.globalLazy(async () => 0, { invalidateWith: [DepartmentEntity], useBaseImplementation: true }));
        assert.equal(CacheLogic.getCacheType(DepartmentEntity), "None");
    });
});
