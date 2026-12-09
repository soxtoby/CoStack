import { auth, isHttpsUrl } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { loadAuthorization, may } from "../auth/authorization";
import { DatabaseOAuthProvider, publicClientMetadata } from "./oauth-provider";
import type { OAuthContext, StoredAuthorization } from "./oauth-provider";
import { envelopeFrom, toStrings } from "./secrets";
import type { SecretVault } from "./secrets";
import type { OAuthClientConfig, OAuthClientSummary } from "./types";

const FLOW_LIFETIME_MS = 10 * 60 * 1000;

/** Where upstream authorization servers send Users back, so a configured OAuth application must register it as a redirect URI. */
export function upstreamOAuthCallbackUrl(applicationUrl: string) {
    return new URL("/api/upstream-oauth/callback", applicationUrl).toString();
}

export class UpstreamOAuth {
    constructor(
        private readonly pool: Pool,
        private readonly vault: SecretVault,
        private readonly applicationUrl = process.env.APPLICATION_URL
    ) {}

    async configureConnection(
        connectionId: string,
        config: OAuthClientConfig | undefined
    ) {
        if (config && !config.clientSecret) {
            const existing = await this.connectionClient(connectionId);
            if (existing?.clientSecret && existing.clientId !== config.clientId)
                throw new Error("Enter a new client secret when changing Client ID");
            config = { ...config, clientSecret: existing?.clientSecret ?? "" };
        }
        const envelope = config
            ? await this.vault.seal(toStrings(config))
            : undefined;
        const result = await this.pool.query(
            `UPDATE mcp_connections SET oauth_client_ciphertext=$1,
       oauth_client_nonce=$2, oauth_client_format_version=$3,
       revision=revision+1, updated_at=now() WHERE id=$4`,
            [
                envelope?.ciphertext ?? null,
                envelope?.nonce ?? null,
                envelope?.version ?? null,
                connectionId
            ]
        );
        if (result.rowCount !== 1)
            throw new Error("Connection not found");
    }

    async configuration(
        connectionId: string
    ): Promise<OAuthClientSummary | undefined> {
        const client = await this.connectionClient(connectionId);
        return client
            ? {
                clientId: client.clientId,
                ...(client.scope ? { scope: client.scope } : {}),
                hasSecret: !!client.clientSecret
            }
            : undefined;
    }

    private async connectionClient(connectionId: string) {
        const result = await this.pool.query(
            `SELECT oauth_client_ciphertext, oauth_client_nonce, oauth_client_format_version
       FROM mcp_connections WHERE id=$1`,
            [connectionId]
        );
        const row = result.rows[0];
        if (!row)
            throw new Error("Connection not found");
        return row.oauth_client_ciphertext
            ? ((await this.vault.open(envelopeFrom(row))) as OAuthClientConfig)
            : undefined;
    }

    async start(accountId: string, principalId: string) {
        const context = await this.context(accountId, principalId);
        const state = randomUUID();
        const envelope = await this.vault.seal({});
        await this.pool.query(
            `INSERT INTO upstream_oauth_flows
       (state, connection_id, account_id, principal_id, secret_ciphertext,
        secret_nonce, secret_format_version, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
                state,
                context.connectionId,
                accountId,
                principalId,
                envelope.ciphertext,
                envelope.nonce,
                envelope.version,
                new Date(Date.now() + FLOW_LIFETIME_MS)
            ]
        );
        const provider = this.createProvider(context, state);
        const result = await auth(provider, {
            serverUrl: context.serverUrl,
            ...(context.client?.scope ? { scope: context.client.scope } : {})
        });
        if (result !== "REDIRECT" || !provider.authorizationUrl)
            throw new Error("Upstream did not start interactive authorization");
        return { authorizationUrl: provider.authorizationUrl.toString() };
    }

    /** Any attempt consumes the flow, so a code delivered to someone else's browser cannot be replayed by its starter. */
    async finish(state: string, code: string, principalId: string | undefined) {
        const flow = await this.pool.query(
            `DELETE FROM upstream_oauth_flows WHERE state=$1 AND expires_at>now()
       RETURNING connection_id, account_id, principal_id, secret_ciphertext,
                 secret_nonce, secret_format_version`,
            [state]
        );
        const row = flow.rows[0];
        if (!row)
            throw new Error("Authorization state is invalid or expired");
        if (row.principal_id != principalId) {
            throw new Error(
                "Only the User who started this authorization can complete it"
            );
        }
        const context = await this.context(
            row.account_id as string,
            row.principal_id as string
        );
        const provider = this.createProvider(context, "", await this.open(row));
        const result = await auth(provider, {
            serverUrl: context.serverUrl,
            authorizationCode: code,
            ...(context.client?.scope ? { scope: context.client.scope } : {})
        });
        if (result !== "AUTHORIZED")
            throw new Error("Authorization did not complete");
        return { accountId: context.accountId, connectionId: context.connectionId };
    }

    async provider(accountId: string) {
        return this.createProvider(await this.context(accountId), "");
    }

    /** Authorization servers fetch this from its own URL, which is CoStack's client ID with them. */
    clientMetadataDocument(): OAuthClientInformationFull {
        return {
            client_id: this.clientMetadataUrl(),
            ...publicClientMetadata(this.callbackUrl())
        };
    }

    private createProvider(
        context: OAuthContext,
        flowState: string,
        flow?: StoredAuthorization
    ) {
        const clientMetadataUrl = this.clientMetadataUrl();
        return new DatabaseOAuthProvider(
            this.pool,
            this.vault,
            context,
            this.callbackUrl(),
            // The SDK rejects a non-HTTPS client ID even before falling back to
            // registration, so plain-HTTP deployments offer none.
            isHttpsUrl(clientMetadataUrl) ? clientMetadataUrl : undefined,
            flowState,
            flow
        );
    }

    private clientMetadataUrl() {
        return new URL("/api/upstream-oauth/client-metadata", this.requiredApplicationUrl()).toString();
    }

    private callbackUrl() {
        return upstreamOAuthCallbackUrl(this.requiredApplicationUrl());
    }

    private requiredApplicationUrl() {
        if (!this.applicationUrl)
            throw new Error("APPLICATION_URL is required for upstream OAuth");
        return this.applicationUrl;
    }

    private async context(
        accountId: string,
        principalId?: string
    ): Promise<OAuthContext> {
        const result = await this.pool.query(
            `SELECT a.id account_id, a.kind, a.owner_user_id, a.display_name, c.id connection_id,
              c.transport_config, c.oauth_client_ciphertext,
              c.oauth_client_nonce, c.oauth_client_format_version
       FROM mcp_accounts a JOIN mcp_connections c ON c.id=a.connection_id
       WHERE a.id=$1`,
            [accountId]
        );
        const row = result.rows[0];
        if (!row)
            throw new Error("Account not found");
        if (
            principalId
            && row.kind === "personal"
            && row.owner_user_id !== principalId
        ) {
            throw new Error("Personal Account belongs to another User");
        }
        if (principalId && row.kind == "shared") {
            const authorization = await loadAuthorization(principalId, this.pool);
            if (!authorization || !may(authorization, "manage_accounts"))
                throw new Error("Shared Account authorization requires manage_accounts");
        }
        const transport = row.transport_config as { kind: string; url?: string; };
        if (transport.kind !== "streamable_http" || !transport.url)
            throw new Error("OAuth requires a Streamable HTTP Connection");
        const client = row.oauth_client_ciphertext
            ? (fromStrings(
                await this.vault.open(envelopeFrom(row))
            ) as OAuthClientConfig)
            : undefined;
        return {
            accountId,
            displayName: row.display_name as string,
            connectionId: row.connection_id as string,
            serverUrl: transport.url,
            client
        };
    }

    private open(row: Record<string, unknown>) {
        return this.vault.open(envelopeFrom(row)) as Promise<StoredAuthorization>;
    }
}

function fromStrings(value: Record<string, string>) {
    return value;
}
