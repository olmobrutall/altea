import { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import { SqlMigrationEntity, TypeScriptMigrationEntity, LoadMethodLogEntity } from "../data/Migrations";

// The client half: what makes /find/SqlMigration & co. work at all, since a type is only known to the
// client once `cb.configure` names it — and the default columns, since `withQuery()` takes no projection.
//
// No views: a history row is read, not edited, so the auto-generated one from the property routes does.
//
// See port/Migrations.md.
export namespace MigrationsClient {
    export function start(cb: ClientBuilder): void {

        cb.configure(SqlMigrationEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(a => a.id)),
                    token(q(a => a.versionNumber)),
                    token(q(a => a.comment)),
                ],
            }));

        cb.configure(TypeScriptMigrationEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(a => a.id)),
                    token(q(a => a.uniqueName)),
                    token(q(a => a.executionDate)),
                ],
            }));

        cb.configure(LoadMethodLogEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(a => a.id)),
                    token(q(a => a.start)),
                    token(q(a => a.end)),
                    token(q(a => a.className)),
                    token(q(a => a.methodName)),
                    token(q(a => a.description)),
                    token(q(a => a.exception)),
                ],
            }));
    }
}
