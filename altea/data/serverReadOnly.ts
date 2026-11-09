/**
 * The members of one modifiable that are read-only by a rule only the SERVER can answer — Signum's
 * `propsMeta`, the `IsPropertyReadonly` result its serializer writes per instance. A rule in `data/`
 * (`@isReadOnly`) runs on both tiers and needs none of this; a server-only, possibly database-reading rule
 * (`ServerReadOnlyLogic.register`) reaches the client through these two sets.
 *
 * Two maps, so a payload can never set what the other tier decided: the server writes `evaluated` (read by
 * its serializer and its write gate), the deserializer writes `received` (read by the client's Binding).
 */
export namespace ServerReadOnly {
    const evaluatedMembers = new WeakMap<object, ReadonlySet<string>>();
    const receivedMembers = new WeakMap<object, ReadonlySet<string>>();

    export function evaluated(m: object): ReadonlySet<string> | undefined {
        return evaluatedMembers.get(m);
    }

    export function setEvaluated(m: object, members: ReadonlySet<string> | undefined): void {
        if (members == null || members.size === 0)
            evaluatedMembers.delete(m);
        else
            evaluatedMembers.set(m, members);
    }

    export function received(m: object): ReadonlySet<string> | undefined {
        return receivedMembers.get(m);
    }

    /** From the wire's `propsMeta`: a bare name is read-only, a `!name` is hidden (not recorded here). */
    export function setReceived(m: object, propsMeta: unknown): void {
        const names = Array.isArray(propsMeta)
            ? propsMeta.filter((n): n is string => typeof n === "string" && !n.startsWith("!"))
            : [];
        if (names.length === 0)
            receivedMembers.delete(m);
        else
            receivedMembers.set(m, new Set(names));
    }
}
