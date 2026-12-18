// The parts of this application that accept only tokens issued for them (RFC 8707 resource indicators): an MCP
// endpoint, for instance. A module registers its resource at start; an OAuth server (altea-auth-app-grants) issues a
// token bound to one when a client asks for it, and AuthTokenServer.checkAudience keeps that token inside it.
//
// Registered in code, not stored: nothing in the database refers to a resource yet.

export interface ProtectedResource {
    /** Where it lives, e.g. `/api/mcp`. The token's audience, and the prefix its requests must stay under. */
    path: string;
    /** The scopes a client may ask for, with this resource. */
    scopes: string[];
    /** What the consent page calls it. */
    niceName: () => string;
}

export namespace ProtectedResources {

    const resources = new Map<string, ProtectedResource>();

    export function register(resource: ProtectedResource): void {
        if (!resource.path.startsWith("/") || resource.path.endsWith("/"))
            throw new Error(`A protected resource path starts with / and does not end with one: '${resource.path}'`);
        resources.set(resource.path, resource);
    }

    export function get(path: string): ProtectedResource | undefined {
        return resources.get(path);
    }

    export function all(): ProtectedResource[] {
        return [...resources.values()];
    }

    /** Whether a request to `requestPath` is inside the resource at `resourcePath`. */
    export function contains(resourcePath: string, requestPath: string): boolean {
        return requestPath === resourcePath || requestPath.startsWith(resourcePath + "/");
    }
}
