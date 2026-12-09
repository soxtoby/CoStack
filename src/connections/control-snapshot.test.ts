import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Pool } from "pg";
import type { Capability } from "../auth/authorization";
import { migrate } from "../database/migrate";
import { connectionSnapshot } from "./control-snapshot";

const database = await PGlite.create();
const socket = new PGLiteSocketServer({
    db: database,
    host: "127.0.0.1",
    port: 0
});
await socket.start();
const [, port] = socket.getServerConn().split(":");
if (!port)
    throw new Error("PGlite did not bind TCP");
const pool = new Pool({
    host: "127.0.0.1",
    port: Number(port),
    database: "postgres",
    user: "postgres",
    max: 1
});

beforeAll(async () => migrate(pool));
afterAll(async () => {
    await pool.end();
    await Bun.sleep(10);
    await socket.stop();
    await database.close();
});

beforeAll(async () => {
    await pool.query(
        "INSERT INTO organizations (id, display_name) VALUES ('org', 'Test')"
    );
    await pool.query(
        "INSERT INTO groups (id, organization_id, display_name) VALUES ('readers', 'org', 'Readers')"
    );
    await pool.query(`INSERT INTO mcp_connections
    (id, organization_id, display_name, namespace, transport, transport_config, state)
    VALUES ('connection', 'org', 'GitHub', 'github', 'streamable_http', '{"kind":"streamable_http","url":"https://example.test/mcp"}', 'enabled')`);
    await pool.query(
        "INSERT INTO connection_groups (connection_id, group_id) VALUES ('connection', 'readers')"
    );
    for (const id of ["recovery-admin", "other-user"]) {
        await pool.query(
            "INSERT INTO principals (id, organization_id, kind, display_name) VALUES ($1, 'org', 'user', $1)",
            [id]
        );
        await pool.query(
            "INSERT INTO users (principal_id, email) VALUES ($1, $2)",
            [id, id + "@example.test"]
        );
        await pool.query(
            "INSERT INTO group_memberships (group_id, principal_id) VALUES ('readers', $1)",
            [id]
        );
        await pool.query(
            `INSERT INTO mcp_accounts (id, connection_id, kind, owner_user_id, display_name, namespace)
      VALUES ($1, 'connection', 'personal', $1, $1, 'github_personal')`,
            [id]
        );
    }
    await pool.query(`INSERT INTO mcp_accounts (id, connection_id, kind, display_name, namespace)
    VALUES ('shared', 'connection', 'shared', 'Shared', 'github_shared')`);
});

for (
    const [role, administrator, capabilities] of [
        ["member", false, []],
        ["account manager", false, ["manage_accounts"]],
        ["connection manager", false, ["manage_connections"]],
        ["administrator", true, []]
    ] as const
) {
    test(
        role + " receives OAuth metadata only with connection management access",
        async () => {
            await pool.query(
                "UPDATE mcp_connections SET oauth_client_ciphertext=$1, oauth_client_nonce=$1, oauth_client_format_version=1 WHERE id='connection'",
                [new Uint8Array([1])]
            );
            let reads = 0;
            try {
                const response = await connectionSnapshot(
                    pool,
                    {
                        id: "other-user",
                        disabled: false,
                        administrator,
                        capabilities: new Set<Capability>(capabilities)
                    },
                    new URL("http://localhost/api/control?connection=connection"),
                    () => Promise.resolve({ rows: [] }),
                    () => {
                        reads++;
                        return Promise.resolve({
                            clientId: "saved-client",
                            scope: "read",
                            hasSecret: true
                        });
                    },
                    undefined,
                    "https://gateway.test/api/upstream-oauth/callback"
                );
                const data = await response.json();
                const allowed = administrator || role == "connection manager";
                expect(reads).toBe(allowed ? 1 : 0);
                expect(data.detail.oauth_application).toEqual(
                    allowed
                        ? { clientId: "saved-client", scope: "read", hasSecret: true }
                        : undefined
                );
                expect(data.oauthRedirectUri).toBe(
                    allowed ? "https://gateway.test/api/upstream-oauth/callback" : undefined
                );
                expect(JSON.stringify(data)).not.toContain("oauth_client_ciphertext");
            } finally {
                await pool.query(
                    "UPDATE mcp_connections SET oauth_client_ciphertext=null, oauth_client_nonce=null, oauth_client_format_version=null WHERE id='connection'"
                );
            }
        }
    );
    test(
        role
            + " receives credential names and plain variables only for reconfigurable accounts",
        async () => {
            await pool.query(
                "UPDATE mcp_accounts SET secret_ciphertext=$1, secret_nonce=$1, secret_format_version=1, variables=jsonb_build_object('BASE_URL', id) WHERE id IN ('shared', 'other-user', 'recovery-admin')",
                [new Uint8Array([1])]
            );
            try {
                const response = await connectionSnapshot(
                    pool,
                    {
                        id: "other-user",
                        disabled: false,
                        administrator,
                        capabilities: new Set<Capability>(capabilities)
                    },
                    new URL("http://localhost/api/control?connection=connection"),
                    () => Promise.resolve({ rows: [] }),
                    undefined,
                    id => Promise.resolve([`${id}_KEY`])
                );
                const data = await response.json();
                const accounts = Object.fromEntries(
                    data.detail.accounts.map(
                        (account: {
                            id: string;
                            secret_names?: Array<string>;
                            variables?: Record<string, string>;
                        }) => [
                            account.id,
                            { names: account.secret_names, variables: account.variables }
                        ]
                    )
                );
                expect(accounts["other-user"]).toEqual({
                    names: ["other-user_KEY"],
                    variables: { BASE_URL: "other-user" }
                });
                expect(accounts.shared).toEqual(
                    administrator || role === "account manager"
                        ? { names: ["shared_KEY"], variables: { BASE_URL: "shared" } }
                        : { names: undefined, variables: undefined }
                );
                expect(JSON.stringify(data)).not.toContain("secret_ciphertext");
            } finally {
                await pool.query(
                    "UPDATE mcp_accounts SET secret_ciphertext=null, secret_nonce=null, secret_format_version=null, variables='{}'"
                );
            }
        }
    );
    test(role + " sees only shared and their own personal accounts", async () => {
        for (const id of ["other-user", "recovery-admin"]) {
            const response = await connectionSnapshot(
                pool,
                {
                    id,
                    disabled: false,
                    administrator,
                    capabilities: new Set<Capability>(capabilities)
                },
                new URL("http://localhost/api/control?connection=connection"),
                () => Promise.resolve({ rows: [] })
            );
            const data = await response.json();
            expect(
                data.connections.map((connection: { id: string; }) => connection.id)
            ).toEqual(["connection"]);
            expect(
                data.detail.accounts
                    .map((account: { id: string; }) => account.id)
                    .sort()
            ).toEqual([id, "shared"].sort());
            expect(
                data.connections
                    .find((connection: { id: string; }) => connection.id === "connection")
                    .accounts.map((account: { id: string; }) => account.id)
                    .sort()
            ).toEqual([id, "shared"].sort());
        }
    });
}

test("when an Account was rejected upstream, the snapshot reports why", async () => {
    await pool.query(
        "UPDATE mcp_accounts SET authorization_error='Refresh token expired', authorization_failed_at=now() WHERE id='shared'"
    );
    try {
        const response = await connectionSnapshot(
            pool,
            {
                id: "other-user",
                disabled: false,
                administrator: true,
                capabilities: new Set<Capability>()
            },
            new URL("http://localhost/api/control?connection=connection"),
            () => Promise.resolve({ rows: [] })
        );

        const result = await response.json();

        expect(result.detail.accounts).toContainEqual(
            expect.objectContaining({
                id: "shared",
                authorization_error: "Refresh token expired"
            })
        );
    } finally {
        await pool.query(
            "UPDATE mcp_accounts SET authorization_error=NULL, authorization_failed_at=NULL WHERE id='shared'"
        );
    }
});

test("connection list reports Ready only to Users with a usable Account once tools are discovered", async () => {
    await pool.query(
        "UPDATE mcp_accounts SET secret_ciphertext=$1, secret_nonce=$1, secret_format_version=1 WHERE id='other-user'",
        [new Uint8Array([1])]
    );
    await pool.query(
        "INSERT INTO connection_tools (connection_id, name, input_schema) VALUES ('connection', 'search', '{}')"
    );
    try {
        const signedIn = await readinessFor("other-user");
        const signedOut = await readinessFor("recovery-admin");

        expect(signedIn).toBe("ready");
        expect(signedOut).toBe("sign_in");
    } finally {
        await pool.query("DELETE FROM connection_tools WHERE connection_id='connection'");
        await pool.query(
            "UPDATE mcp_accounts SET secret_ciphertext=null, secret_nonce=null, secret_format_version=null"
        );
    }
});

test("connection list asks account managers, but not members, to re-authorize a rejected Shared Account", async () => {
    await pool.query(
        "UPDATE mcp_accounts SET secret_ciphertext=$1, secret_nonce=$1, secret_format_version=1, authorization_error='Refresh token expired', authorization_failed_at=now() WHERE id='shared'",
        [new Uint8Array([1])]
    );
    await pool.query(
        "INSERT INTO connection_tools (connection_id, name, input_schema) VALUES ('connection', 'search', '{}')"
    );
    try {
        const accountManager = await readinessFor("recovery-admin", ["manage_accounts"]);
        const member = await readinessFor("recovery-admin");

        expect(accountManager).toBe("reauthorize");
        expect(member).toBe("sign_in");
    } finally {
        await pool.query("DELETE FROM connection_tools WHERE connection_id='connection'");
        await pool.query(
            "UPDATE mcp_accounts SET secret_ciphertext=null, secret_nonce=null, secret_format_version=null, authorization_error=null, authorization_failed_at=null"
        );
    }
});

async function readinessFor(principalId: string, capabilities: Array<Capability> = []) {
    const response = await connectionSnapshot(
        pool,
        {
            id: principalId,
            disabled: false,
            administrator: false,
            capabilities: new Set(capabilities)
        },
        new URL("http://localhost/api/control"),
        () => Promise.resolve({ rows: [] })
    );
    const data = await response.json();
    return data.connections.find((connection: { id: string; }) => connection.id == "connection").readiness;
}
