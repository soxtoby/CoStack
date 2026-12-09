import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { auth, selectResourceURL } from "@modelcontextprotocol/sdk/client/auth.js";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Pool } from "pg";
import { migrate } from "../database/migrate";
import { ConnectionManager } from "./manager";
import { UpstreamOAuth } from "./oauth";
import { upstreamOAuthHandler } from "./oauth-handler";
import { SecretVault } from "./secrets";
import type { UpstreamClient } from "./upstream";

const database = await PGlite.create();
const socket = new PGLiteSocketServer({
    db: database,
    host: "127.0.0.1",
    port: 0
});
await socket.start();
const [, databasePort] = socket.getServerConn().split(":");
const pool = new Pool({
    host: "127.0.0.1",
    port: Number(databasePort),
    database: "postgres",
    user: "postgres",
    max: 1
});
const vault = await SecretVault.fromBase64(
    crypto.getRandomValues(new Uint8Array(32)).toBase64()
);
const fakeUpstream: UpstreamClient = {
    listTools: () => Promise.resolve([]),
    callTool: () => Promise.resolve({}),
    close: () => Promise.resolve()
};
const manager = new ConnectionManager(pool, vault, () => Promise.resolve(fakeUpstream));
let tokenRequest = new URLSearchParams();
let tokenRequests = 0;
let tokenResponse: "granted" | "invalid_grant" | "unavailable" = "granted";
let tokenLifetime = 3600;
let oauthBase = "";
let registrations = 0;
let readsClientMetadataDocuments = false;
const oauthServer: Bun.Server<undefined> = Bun.serve({
    port: 0,
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.includes("oauth-protected-resource")) {
            return Response.json({
                resource: `${oauthBase}mcp`,
                authorization_servers: [oauthBase]
            });
        }
        if (url.pathname.includes("oauth-authorization-server")) {
            return Response.json({
                issuer: oauthBase,
                authorization_endpoint: `${oauthBase}authorize`,
                token_endpoint: `${oauthBase}token`,
                ...(readsClientMetadataDocuments
                    ? { client_id_metadata_document_supported: true }
                    : { registration_endpoint: `${oauthBase}register` }),
                response_types_supported: ["code"],
                code_challenge_methods_supported: ["S256"],
                token_endpoint_auth_methods_supported: ["client_secret_basic", "none"]
            });
        }
        if (url.pathname === "/register") {
            const metadata = await request.json();
            expect(metadata.token_endpoint_auth_method).toBe("none");
            expect(metadata.redirect_uris).toEqual([
                "http://gateway.test/api/upstream-oauth/callback"
            ]);
            registrations++;
            return Response.json({
                ...metadata,
                client_id: `dynamic-${registrations}`
            });
        }
        if (url.pathname === "/token") {
            tokenRequest = new URLSearchParams(await request.text());
            tokenRequests++;
            if (/^(dynamic-|https:)/.test(tokenRequest.get("client_id") ?? ""))
                expect(request.headers.has("authorization")).toBe(false);
            else
                expect(request.headers.get("authorization")).toStartWith("Basic ");
            if (tokenResponse === "invalid_grant") {
                return Response.json(
                    {
                        error: "invalid_grant",
                        error_description: "Refresh token expired"
                    },
                    { status: 400 }
                );
            }
            if (tokenResponse === "unavailable")
                return new Response("maintenance", { status: 503 });
            return Response.json({
                access_token: "access",
                refresh_token: "refresh",
                token_type: "Bearer",
                expires_in: tokenLifetime
            });
        }
        return new Response("not found", { status: 404 });
    }
});
oauthBase = oauthServer.url.toString();

beforeAll(async () => {
    await migrate(pool);
    await pool.query(
        "INSERT INTO organizations (id, display_name) VALUES ('org', 'Test')"
    );
    await pool.query(
        "INSERT INTO groups (id, organization_id, display_name) VALUES ('managers', 'org', 'Managers')"
    );
    await pool.query(
        "INSERT INTO group_capabilities (group_id, capability_name) VALUES ('managers', 'manage_accounts')"
    );
    await pool.query(
        "INSERT INTO groups (id, organization_id, display_name, is_administrators) VALUES ('administrators', 'org', 'Administrators', true)"
    );
    for (const id of ["administrator", "manager", "user", "other"]) {
        await pool.query(
            "INSERT INTO principals (id, organization_id, kind, display_name) VALUES ($1,'org','user',$1)",
            [id]
        );
        await pool.query("INSERT INTO users (principal_id, email) VALUES ($1,$2)", [
            id,
            `${id}@test`
        ]);
    }
    await pool.query(
        "INSERT INTO group_memberships (group_id, principal_id) VALUES ('managers','manager')"
    );
    await pool.query(
        "INSERT INTO group_memberships (group_id, principal_id) VALUES ('administrators','administrator')"
    );
});

afterAll(async () => {
    oauthServer.stop(true);
    await manager.close();
    await pool.end();
    await Bun.sleep(10);
    await socket.stop();
    await database.close();
});

describe("upstream OAuth", () => {
    test("returns safe application settings and preserves an unchanged secret", async () => {
        const connection = await manager.create({
            organizationId: "org",
            displayName: "Saved OAuth settings",
            transport: { kind: "streamable_http", url: `${oauthBase}mcp` },
            groupIds: [],
            policies: [],
            state: "disabled"
        });
        const oauth = new UpstreamOAuth(pool, vault, "http://gateway.test");
        await oauth.configureConnection(connection.id, {
            clientId: "saved-client",
            clientSecret: "original-secret",
            scope: "read"
        });
        await oauth.configureConnection(connection.id, {
            clientId: "saved-client",
            clientSecret: "",
            scope: "read write"
        });
        expect(await oauth.configuration(connection.id)).toEqual({
            clientId: "saved-client",
            scope: "read write",
            hasSecret: true
        });
        const account = await manager.addAccount({
            connectionId: connection.id,
            kind: "personal",
            ownerUserId: "user",
            displayName: "Saved settings"
        });
        expect(
            await (await oauth.provider(account.id)).clientInformation()
        ).toEqual({ client_id: "saved-client", client_secret: "original-secret" });
        await expect(
            oauth.configureConnection(connection.id, {
                clientId: "different-client",
                clientSecret: ""
            })
        ).rejects.toThrow("Enter a new client secret");
        await oauth.configureConnection(connection.id, {
            clientId: "saved-client",
            clientSecret: "replacement-secret"
        });
        expect(
            await (await oauth.provider(account.id)).clientInformation()
        ).toEqual({
            client_id: "saved-client",
            client_secret: "replacement-secret"
        });
        await oauth.configureConnection(connection.id, undefined);
        expect(await oauth.configuration(connection.id)).toBeUndefined();
    });

    test("registers automatically without a configured client and keeps registration scoped to the Account", async () => {
        const connection = await manager.create({
            organizationId: "org",
            displayName: "Automatic OAuth",
            transport: { kind: "streamable_http", url: `${oauthBase}mcp` },
            groupIds: [],
            policies: [],
            state: "disabled"
        });
        const account = await manager.addAccount({
            connectionId: connection.id,
            kind: "personal",
            ownerUserId: "user",
            displayName: "Automatic"
        });
        const oauth = new UpstreamOAuth(pool, vault, "http://gateway.test");
        const started = await oauth.start(account.id, "user");
        const authorization = new URL(started.authorizationUrl);
        const clientId = authorization.searchParams.get("client_id")!;
        expect(clientId).toStartWith("dynamic-");
        expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
        const before = await (await oauth.provider(account.id)).tokens();
        expect(before).toBeUndefined();
        const callback = await upstreamOAuthHandler(
            new Request(
                `http://gateway.test/api/upstream-oauth/callback?state=${authorization.searchParams.get("state")}&code=test-code`
            ),
            {
                startOAuth: (id, principal) => oauth.start(id, principal),
                finishOAuth: (state, code, principal) => oauth.finish(state, code, principal),
                clientMetadataDocument: () => oauth.clientMetadataDocument()
            },
            "user"
        );
        expect(callback.status).toBe(303);
        expect(new URL(callback.headers.get("location")!).pathname).toBe(
            "/connections"
        );
        expect(
            new URL(callback.headers.get("location")!).searchParams.get("connection")
        ).toBe(connection.id);
        expect(tokenRequest.get("client_id")).toBe(clientId);
        expect(tokenRequest.get("code_verifier")).toBeTruthy();
        const provider = await oauth.provider(account.id);
        expect((await provider.clientInformation())?.client_id).toBe(clientId);
        expect((await provider.tokens())?.access_token).toBe("access");
        const previousUrl = process.env.APPLICATION_URL;
        process.env.APPLICATION_URL = "http://gateway.test";
        let connections = 0;
        const connectedManager = new ConnectionManager(
            pool,
            vault,
            async (_config, secrets, authProvider) => {
                expect(secrets).toEqual({});
                expect((await authProvider?.clientInformation())?.client_id).toBe(
                    clientId
                );
                expect((await authProvider?.tokens())?.access_token).toBe("access");
                connections++;
                return fakeUpstream;
            }
        );
        if (previousUrl === undefined)
            delete process.env.APPLICATION_URL;
        else
            process.env.APPLICATION_URL = previousUrl;
        try {
            await connectedManager.refreshConnection(connection.id, "user");
            await connectedManager.setEnabled(connection.id, true);
            await connectedManager.callAccountTool(
                connection.id,
                account.id,
                "read_issue",
                {}
            );
            expect(connections).toBe(2);
        } finally {
            await connectedManager.close();
        }
        const other = await manager.addAccount({
            connectionId: connection.id,
            kind: "personal",
            ownerUserId: "other",
            displayName: "Other"
        });
        expect(
            await (await oauth.provider(other.id)).clientInformation()
        ).toBeUndefined();
        await expect(oauth.start(account.id, "other")).rejects.toThrow(
            "another User"
        );
        await expect(
            oauth.finish(
                authorization.searchParams.get("state")!,
                "test-code",
                "user"
            )
        ).rejects.toThrow("invalid or expired");
        const encrypted = await pool.query(
            "SELECT secret_ciphertext FROM mcp_accounts WHERE id=$1",
            [account.id]
        );
        expect(
            new TextDecoder().decode(encrypted.rows[0].secret_ciphertext)
        ).not.toContain(clientId);
    });
    test("authorizes a Personal Account with discovery, state, PKCE, and encrypted tokens", async () => {
        const connection = await manager.create({
            organizationId: "org",
            displayName: "OAuth MCP",
            transport: { kind: "streamable_http", url: `${oauthServer.url}mcp` },
            groupIds: [],
            policies: [],
            state: "disabled"
        });
        const account = await manager.addAccount({
            connectionId: connection.id,
            kind: "personal",
            ownerUserId: "user",
            displayName: "Mine"
        });
        const oauth = new UpstreamOAuth(pool, vault, "http://gateway.test");
        await oauth.configureConnection(connection.id, {
            clientId: "client",
            clientSecret: "secret",
            scope: "mcp"
        });
        await expect(oauth.start(account.id, "other")).rejects.toThrow(
            "another User"
        );
        const started = await oauth.start(account.id, "user");
        const authorization = new URL(started.authorizationUrl);
        expect(authorization.searchParams.get("code_challenge")).toBeTruthy();
        expect(authorization.searchParams.get("redirect_uri")).toBe(
            "http://gateway.test/api/upstream-oauth/callback"
        );
        expect(authorization.searchParams.get("resource")).toBe(`${oauthBase}mcp`);
        await oauth.finish(authorization.searchParams.get("state")!, "code", "user");
        expect(tokenRequest.get("code_verifier")).toBeTruthy();
        expect(tokenRequest.get("resource")).toBe(`${oauthBase}mcp`);
        const stored = await pool.query(
            "SELECT secret_ciphertext FROM mcp_accounts WHERE id=$1",
            [account.id]
        );
        expect(
            new TextDecoder().decode(stored.rows[0].secret_ciphertext)
        ).not.toContain("access");
        expect(await (await oauth.provider(account.id)).tokens()).toMatchObject({
            access_token: "access",
            refresh_token: "refresh"
        });
        expect(
            await auth(await oauth.provider(account.id), {
                serverUrl: `${oauthBase}mcp`
            })
        ).toBe("AUTHORIZED");
        expect(tokenRequest.get("grant_type")).toBe("refresh_token");
        expect(tokenRequest.get("resource")).toBe(`${oauthBase}mcp`);
        await expect(
            selectResourceURL(`${oauthBase}mcp`, await oauth.provider(account.id), {
                resource: "https://mcp.dev.azure.com/contoso"
            })
        ).rejects.toThrow("does not match");
        await expect(
            oauth.finish(authorization.searchParams.get("state")!, "code", "user")
        ).rejects.toThrow("invalid or expired");
    });

    test("authorizes and refreshes Azure DevOps using its service-wide scope", async () => {
        const serverUrl = "https://mcp.dev.azure.com/contoso";
        const authority = "https://login.microsoftonline.com/organization-tenant";
        const scope = "https://mcp.dev.azure.com/.default offline_access";
        const connection = await manager.create({
            organizationId: "org",
            displayName: "Azure DevOps MCP",
            transport: { kind: "streamable_http", url: serverUrl },
            groupIds: [],
            policies: [],
            state: "disabled"
        });
        const account = await manager.addAccount({
            connectionId: connection.id,
            kind: "personal",
            ownerUserId: "user",
            displayName: "Azure DevOps"
        });
        const oauth = new UpstreamOAuth(pool, vault, "http://gateway.test");
        await oauth.configureConnection(connection.id, {
            clientId: "azure-client",
            clientSecret: "secret",
            scope
        });
        const grants: Array<string | null> = [];
        const entraFetch = Object.assign(
            async (
                input: Parameters<typeof fetch>[0],
                init?: Parameters<typeof fetch>[1]
            ) => {
                const request = new Request(input, init);
                const url = new URL(request.url);
                if (
                    url.href
                        === "https://mcp.dev.azure.com/.well-known/oauth-protected-resource/contoso"
                ) {
                    return Response.json({
                        resource: serverUrl,
                        authorization_servers: [`${authority}/v2.0`],
                        scopes_supported: ["https://mcp.dev.azure.com/.default"]
                    });
                }
                if (url.href === `${authority}/v2.0/.well-known/openid-configuration`) {
                    return Response.json({
                        issuer: `${authority}/v2.0`,
                        authorization_endpoint: `${authority}/oauth2/v2.0/authorize`,
                        token_endpoint: `${authority}/oauth2/v2.0/token`,
                        jwks_uri: `${authority}/discovery/v2.0/keys`,
                        subject_types_supported: ["pairwise"],
                        id_token_signing_alg_values_supported: ["RS256"],
                        response_types_supported: ["code"],
                        token_endpoint_auth_methods_supported: ["client_secret_basic"]
                    });
                }
                if (url.href.startsWith(`${authority}/oauth2/v2.0/`)) {
                    const parameters = url.pathname.endsWith("/authorize")
                        ? url.searchParams
                        : new URLSearchParams(await request.text());
                    const resource = parameters.get("resource");
                    if (resource && resource !== "https://mcp.dev.azure.com") {
                        return Response.json(
                            {
                                error: "invalid_target",
                                error_description: "AADSTS9010010: The resource parameter provided in the request doesn't match with the requested scopes."
                            },
                            { status: 400 }
                        );
                    }
                    if (url.pathname.endsWith("/authorize"))
                        return Response.json({ authorized: true });
                    grants.push(parameters.get("grant_type"));
                    return Response.json({
                        access_token: `azure-access-${grants.length}`,
                        refresh_token: `azure-refresh-${grants.length}`,
                        token_type: "Bearer",
                        expires_in: 3600
                    });
                }
                return new Response("not found", { status: 404 });
            },
            { preconnect: fetch.preconnect }
        );
        const requests = spyOn(globalThis, "fetch").mockImplementation(entraFetch);
        try {
            const started = await oauth.start(account.id, "user");
            const authorization = new URL(started.authorizationUrl);
            expect(authorization.pathname).toBe(
                "/organization-tenant/oauth2/v2.0/authorize"
            );
            expect(authorization.searchParams.get("scope")).toBe(scope);
            expect(await (await fetch(authorization)).json()).toEqual({
                authorized: true
            });
            await oauth.finish(
                authorization.searchParams.get("state")!,
                "code",
                "user"
            );
            expect(await auth(await oauth.provider(account.id), { serverUrl })).toBe(
                "AUTHORIZED"
            );
            expect(grants).toEqual(["authorization_code", "refresh_token"]);
            expect(await (await oauth.provider(account.id)).tokens()).toMatchObject({
                access_token: "azure-access-2",
                refresh_token: "azure-refresh-2"
            });
        } finally {
            requests.mockRestore();
        }
    });

    test("an Administrator can authorize a Shared Account without explicit capabilities or Connection access", async () => {
        const connection = await manager.create({
            organizationId: "org",
            displayName: "Administrator OAuth",
            transport: { kind: "streamable_http", url: `${oauthBase}mcp` },
            groupIds: [],
            policies: [],
            state: "disabled"
        });
        const account = await manager.addAccount({
            connectionId: connection.id,
            kind: "shared",
            displayName: "Administrator shared account"
        });
        const oauth = new UpstreamOAuth(pool, vault, "http://gateway.test");
        const started = await oauth.start(account.id, "administrator");
        const authorization = new URL(started.authorizationUrl);
        expect(authorization.pathname).toBe("/authorize");
        await oauth.finish(
            authorization.searchParams.get("state")!,
            "code",
            "administrator"
        );
        expect(await (await oauth.provider(account.id)).tokens()).toMatchObject({
            access_token: "access",
            refresh_token: "refresh"
        });
    });

    test.each([
        { scenario: "by another User", principalId: "other" },
        { scenario: "without a signed-in User", principalId: undefined }
    ])(
        "finish, $scenario, rejects and discards the authorization",
        async ({ principalId }) => {
            const account = await personalAccount(`Finished ${principalId}`);
            const sut = new UpstreamOAuth(pool, vault, "http://gateway.test");
            const started = await sut.start(account.id, "user");
            const state = new URL(started.authorizationUrl).searchParams.get("state")!;

            await expect(sut.finish(state, "code", principalId)).rejects.toThrow(
                "Only the User who started this authorization can complete it"
            );

            await expect(sut.finish(state, "code", "user")).rejects.toThrow(
                "invalid or expired"
            );
            expect(await (await sut.provider(account.id)).tokens()).toBeUndefined();
        }
    );

    test("a non-administrator needs manage_accounts to authorize a Shared Account", async () => {
        const connectionId = (
            await pool.query(
                "SELECT id FROM mcp_connections WHERE namespace='oauth_mcp'"
            )
        ).rows[0].id as string;
        const account = await manager.addAccount({
            connectionId,
            kind: "shared",
            displayName: "Team"
        });
        const oauth = new UpstreamOAuth(pool, vault, "http://gateway.test");
        await expect(oauth.start(account.id, "user")).rejects.toThrow(
            "manage_accounts"
        );
        expect(
            (await oauth.start(account.id, "manager")).authorizationUrl
        ).toContain("/authorize?");
    });
});

describe("upstream OAuth client metadata document", () => {
    const clientId = "https://gateway.test/api/upstream-oauth/client-metadata";

    beforeAll(() => {
        readsClientMetadataDocuments = true;
    });

    afterAll(() => {
        readsClientMetadataDocuments = false;
    });

    test("upstreamOAuthHandler, given the document URL, serves a document naming that URL and the callback", async () => {
        const sut = new UpstreamOAuth(pool, vault, "https://gateway.test");

        const result = await upstreamOAuthHandler(new Request(clientId), {
            startOAuth: (id, principal) => sut.start(id, principal),
            finishOAuth: (state, code, principal) => sut.finish(state, code, principal),
            clientMetadataDocument: () => sut.clientMetadataDocument()
        });

        expect(await result.json()).toEqual({
            client_id: clientId,
            client_name: "CoStack",
            redirect_uris: ["https://gateway.test/api/upstream-oauth/callback"],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none"
        });
    });

    test("authorization, when the authorization server reads client metadata documents, uses the document URL as the client ID", async () => {
        const account = await personalAccount("Client metadata document");
        const sut = new UpstreamOAuth(pool, vault, "https://gateway.test");

        const authorization = new URL(
            (await sut.start(account.id, "user")).authorizationUrl
        );
        await sut.finish(authorization.searchParams.get("state")!, "code", "user");

        expect(authorization.searchParams.get("client_id")).toBe(clientId);
        expect(tokenRequest.get("client_id")).toBe(clientId);
        expect(
            (await (await sut.provider(account.id)).tokens())?.access_token
        ).toBe("access");
    });

    test("refresh, after authorizing with the document, keeps the document URL as the client ID", async () => {
        const account = await personalAccount("Client metadata document refresh");
        const sut = new UpstreamOAuth(pool, vault, "https://gateway.test");
        const started = await sut.start(account.id, "user");
        await sut.finish(
            new URL(started.authorizationUrl).searchParams.get("state")!,
            "code",
            "user"
        );

        const result = await auth(await sut.provider(account.id), {
            serverUrl: `${oauthBase}mcp`
        });

        expect(result).toBe("AUTHORIZED");
        expect(tokenRequest.get("grant_type")).toBe("refresh_token");
        expect(tokenRequest.get("client_id")).toBe(clientId);
    });
});

describe("upstream OAuth token refresh", () => {
    test("when the upstream rejects the refresh token, keeps the tokens and asks for re-authorization", async () => {
        const { oauth, account, connection } = await authorizedPersonalAccount("Rejected refresh");
        const sut = await oauth.provider(account.id);

        tokenResponse = "invalid_grant";
        try {
            await expect(auth(sut, { serverUrl: `${oauthBase}mcp` })).rejects.toThrow(
                'Account "Rejected refresh" needs to be re-authorized in CoStack: The upstream server rejected the refresh token'
            );
        } finally {
            tokenResponse = "granted";
        }

        expect(await storedSecrets(account.id)).toHaveProperty("oauthTokens");
        expect(await sut.tokens()).toBeUndefined();
        expect(await manager.visibleAccounts(connection.id, "user")).toMatchObject([
            { authorizationError: "The upstream server rejected the refresh token" }
        ]);
    });

    test("when a rejected Account is re-authorized, clears the failure and serves the new tokens", async () => {
        const { oauth, account, connection } = await rejectedPersonalAccount("Re-authorized");

        const started = await oauth.start(account.id, "user");
        await oauth.finish(
            new URL(started.authorizationUrl).searchParams.get("state")!,
            "code",
            "user"
        );

        expect(
            (await manager.visibleAccounts(connection.id, "user"))[0]
                ?.authorizationError
        ).toBeUndefined();
        expect(
            (await (await oauth.provider(account.id)).tokens())?.access_token
        ).toBe("access");
    });

    test("when the token is about to expire, refreshes it once for concurrent callers", async () => {
        tokenLifetime = 0;
        const { oauth, account } = await authorizedPersonalAccount("Expiring");
        tokenLifetime = 3600;
        tokenRequests = 0;

        const results = await Promise.all([
            (await oauth.provider(account.id)).tokens(),
            (await oauth.provider(account.id)).tokens()
        ]);

        expect(tokenRequests).toBe(1);
        expect(tokenRequest.get("grant_type")).toBe("refresh_token");
        expect(results.map(tokens => tokens?.access_token)).toEqual([
            "access",
            "access"
        ]);
        expect(await (await oauth.provider(account.id)).tokens()).toBeDefined();
        expect(tokenRequests).toBe(1);
    });

    test("when the authorization server is unavailable, keeps the current token", async () => {
        tokenLifetime = 0;
        const { oauth, account } = await authorizedPersonalAccount("Unavailable");
        tokenLifetime = 3600;
        const sut = await oauth.provider(account.id);

        tokenResponse = "unavailable";
        try {
            expect((await sut.tokens())?.access_token).toBe("access");
        } finally {
            tokenResponse = "granted";
        }

        expect(await authorizationError(account.id)).toBeNull();
    });

    test("when another call already replaced the tokens, ignores the stale rejection", async () => {
        const { oauth, account } = await authorizedPersonalAccount("Stale rejection");
        const sut = await oauth.provider(account.id);
        await sut.tokens();
        await (
            await oauth.provider(account.id)
        ).saveTokens({
            access_token: "newer",
            token_type: "Bearer",
            refresh_token: "newer-refresh"
        });

        await sut.invalidateCredentials("tokens");

        expect(await authorizationError(account.id)).toBeNull();
        expect((await sut.tokens())?.access_token).toBe("newer");
    });

    async function authorizedPersonalAccount(displayName: string) {
        const connection = await manager.create({
            organizationId: "org",
            displayName,
            transport: { kind: "streamable_http", url: `${oauthBase}mcp` },
            groupIds: [],
            policies: [],
            state: "disabled"
        });
        const account = await manager.addAccount({
            connectionId: connection.id,
            kind: "personal",
            ownerUserId: "user",
            displayName
        });
        const oauth = new UpstreamOAuth(pool, vault, "http://gateway.test");
        const started = await oauth.start(account.id, "user");
        await oauth.finish(
            new URL(started.authorizationUrl).searchParams.get("state")!,
            "code",
            "user"
        );
        return { oauth, account, connection };
    }

    async function rejectedPersonalAccount(displayName: string) {
        const authorized = await authorizedPersonalAccount(displayName);
        tokenResponse = "invalid_grant";
        try {
            await auth(await authorized.oauth.provider(authorized.account.id), {
                serverUrl: `${oauthBase}mcp`
            }).catch(() => undefined);
        } finally {
            tokenResponse = "granted";
        }
        return authorized;
    }

    async function storedSecrets(accountId: string) {
        const row = (
            await pool.query(
                "SELECT secret_ciphertext, secret_nonce, secret_format_version FROM mcp_accounts WHERE id=$1",
                [accountId]
            )
        ).rows[0];
        return vault.open({
            ciphertext: new Uint8Array(row.secret_ciphertext),
            nonce: new Uint8Array(row.secret_nonce),
            version: row.secret_format_version
        });
    }

    async function authorizationError(accountId: string) {
        const result = await pool.query(
            "SELECT authorization_error FROM mcp_accounts WHERE id=$1",
            [accountId]
        );
        return result.rows[0].authorization_error as string | null;
    }
});

async function personalAccount(displayName: string) {
    const connection = await manager.create({
        organizationId: "org",
        displayName,
        transport: { kind: "streamable_http", url: `${oauthBase}mcp` },
        groupIds: [],
        policies: [],
        state: "disabled"
    });
    return manager.addAccount({
        connectionId: connection.id,
        kind: "personal",
        ownerUserId: "user",
        displayName
    });
}
