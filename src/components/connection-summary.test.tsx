import { expect, test } from "bun:test";
import { ConnectionSummary } from "./control-app";
import { render } from "./render-with-router";

test("ConnectionSummary shows the connection's icon and namespace", async () => {
    const result = await render(summary());

    expect(result).toContain('aria-expanded="false"');
    expect(result).toContain("linear__*");
    expect(result).toContain('<img src="/icons/linear.svg"');
});

test("ConnectionSummary for a connection the User hasn't signed in to offers Sign in", async () => {
    const result = await render(summary({ readiness: "sign_in" }));

    expect(result).toContain('<span class="status warn"><i></i>Needs sign-in</span>');
    expect(result).toContain("Sign in so your agent can use it");
    expect(result).toMatch(/href="\/connections\?connection=linear&amp;signIn=true"[^>]*>Sign in<\/a>/);
});

test("ConnectionSummary for an unfinished sign-in offers to finish it", async () => {
    const result = await render(summary({
        readiness: "sign_in",
        accounts: [account({ id: "mine", kind: "personal", display_name: "My account", has_secret: false })]
    }));

    expect(result).toContain("Sign-in to your Account “My account” wasn&#x27;t finished");
    expect(result).toMatch(/href="\/connections\?connection=linear&amp;reauthorize=mine"[^>]*>Finish sign-in<\/a>/);
});

test("ConnectionSummary for a ready connection names the Accounts it uses", async () => {
    const result = await render(summary({
        accounts: [
            account({ id: "work", kind: "personal", display_name: "Work" }),
            account({ id: "team", kind: "shared", display_name: "Team" })
        ]
    }));

    expect(result).toContain('<span class="status ok"><i></i>Ready</span>');
    expect(result).toContain("Uses your Account “Work” and Shared Account “Team”");
    expect(result).not.toContain("connection-action");
});

test("ConnectionSummary for a ready connection without Accounts says no sign-in is needed", async () => {
    const result = await render(summary({ accounts: [] }));

    expect(result).toContain("No sign-in needed");
});

test("ConnectionSummary for a rejected Account offers to re-authorize it", async () => {
    const result = await render(summary({
        readiness: "reauthorize",
        accounts: [account({ id: "work", kind: "personal", display_name: "Work", authorization_error: "Refresh token expired" })]
    }));

    expect(result).toContain("Your Account “Work” needs re-authorization");
    expect(result).toMatch(/href="\/connections\?connection=linear&amp;reauthorize=work"[^>]*>Re-authorize<\/a>/);
});

test("ConnectionSummary for a ready connection with a rejected own Account offers to re-authorize it", async () => {
    const result = await render(summary({
        accounts: [
            account({ id: "work", kind: "personal", display_name: "Work", authorization_error: "Refresh token expired" }),
            account({ id: "team", kind: "shared", display_name: "Team" })
        ]
    }));

    expect(result).toContain("Uses Shared Account “Team”, but your Account “Work” needs re-authorization");
    expect(result).toMatch(/href="\/connections\?connection=linear&amp;reauthorize=work"[^>]*>Re-authorize<\/a>/);
});

test("ConnectionSummary when expanded leaves sign-in to the Account controls below it", async () => {
    const result = await render(summary({ readiness: "sign_in" }, true));

    expect(result).toContain("Sign in so your agent can use it");
    expect(result).not.toContain("connection-action");
});

type ListedConnection = Parameters<typeof ConnectionSummary>[0]["connection"];

function summary(overrides: Partial<ListedConnection> = {}, expanded = false) {
    return (
        <ConnectionSummary
            connection={{
                id: "linear",
                display_name: "Linear",
                namespace: "linear",
                transport: "streamable_http",
                state: "enabled",
                revision: 1,
                healthy: true,
                error: null,
                icon: "/icons/linear.svg",
                group_ids: [],
                accounts: [account({ id: "team", kind: "shared", display_name: "Team" })],
                readiness: "ready",
                ...overrides
            }}
            expanded={expanded}
            canConnections={false}
            select={() => {}}
        />
    );
}

function account(
    fields: Pick<ListedConnection["accounts"][number], "id" | "kind" | "display_name"> & Partial<ListedConnection["accounts"][number]>
) {
    return { has_secret: true, authorization_error: null, ...fields };
}
