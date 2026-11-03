import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";

// UserWithClaims grew ASYNC claim fillers (`fillClaimsAsync`, a Signum FillClaims handler that queries), so
// the server builds a user's claims with `await UserWithClaims.create(user)`, and
// `AuthTokenServer.createToken` — which serializes those claims into the token — returns a Promise.
// Only SERVER files are rewritten: the client keeps the synchronous constructor.

export default class Upgrade_20261103_AsyncServerClaims extends UpgradeBase {
    get description(): string { return "UserWithClaims.create / async AuthTokenServer.createToken on the server"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.server.ts", file => {
            file.replace(/(?<!await\s)AuthTokenServer\.createToken\(/g, "await AuthTokenServer.createToken(");
            // The one-argument constructor only: the two-argument one rebuilds claims already filled.
            file.replace(/new UserWithClaims\(([^(),]+)\)/g, "await UserWithClaims.create($1)");
        });
    }
}
