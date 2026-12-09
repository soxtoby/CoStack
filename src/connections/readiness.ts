/** Whether a User's agent can use an MCP Connection's tools through the Gateway MCP, and if not, what stands in the way. */
export type ConnectionReadiness =
    | "ready"
    | "sign_in"
    | "reauthorize"
    | "no_tools"
    | "disabled"
    | "no_access";

/** Mirrors the gateway's tool selection, so the UI agrees with what agents actually see. */
export function connectionReadiness(facts: {
    enabled: boolean;
    /** The User belongs to a Group assigned to the connection. */
    groupAccess: boolean;
    /** Anyone's Accounts count: the gateway calls a connection anonymously only while it has none. */
    hasAccounts: boolean;
    /** Shared Accounts and the User's own with credentials that upstream has not rejected. */
    usableAccountCount: number;
    /** Rejected Accounts this User may re-authorize. */
    reauthorizableAccountCount: number;
    hasTools: boolean;
}): ConnectionReadiness {
    if (!facts.enabled)
        return "disabled";
    if (!facts.groupAccess)
        return "no_access";

    if (facts.hasAccounts && facts.usableAccountCount == 0)
        return facts.reauthorizableAccountCount > 0 ? "reauthorize" : "sign_in";
    else if (!facts.hasTools) {
        // Servers that require authentication cannot be discovered until someone signs in.
        return facts.hasAccounts ? "no_tools" : "sign_in";
    } else {
        return "ready";
    }
}
