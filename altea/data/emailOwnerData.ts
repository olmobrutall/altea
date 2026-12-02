import { reflect } from "./reflection";
import { ModelEntity, type Entity } from "./entity";
import { Lite } from "./lite";
import { implementedByAll } from "./decorators";
import { CultureInfoEntity } from "./cultureInfoEntity";

// Port of Signum/Basics/EmailOwnerData.cs.

/** An entity that can be mailed: it says, in a form a query can translate, who it is as an addressee. */
export interface IEmailOwnerEntity extends Entity {
    /** `@quoted`, so a From / Recipient token can end in `EmailOwnerData` and read it in the query. */
    emailOwnerData(): EmailOwnerData;
}

/** Everything a From / Recipient needs about one addressee. */
@reflect
export class EmailOwnerData extends ModelEntity {
    @implementedByAll
    owner: Lite<IEmailOwnerEntity> | null;
    email: string | null;
    displayName: string | null;
    cultureInfo: CultureInfoEntity | null;
    externalId: string | null;

    static fromAddress(email: string, displayName: string | null = null): EmailOwnerData {
        return EmailOwnerData.create({ owner: null, email, displayName, cultureInfo: null, externalId: null });
    }

    toString(): string {
        return `${this.displayName ?? ""} <${this.email ?? ""}> (${this.owner?.toString() ?? ""})`;
    }
}
