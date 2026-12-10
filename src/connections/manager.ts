import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { asError, logger } from "../server/logging";
import { recordAuthorizationFailure, UpstreamAuthorizationRequiredError } from "./authorization-failure";
import { deriveNamespace } from "./namespace";
import { UpstreamOAuth } from "./oauth";
import { withoutOAuthState } from "./oauth-provider";
import { policyFromRow, validateToolPolicy } from "./policy";
import type { SecretVault } from "./secrets";
import type { AccountSummary, ConnectionInput, DiscoveredTool, OAuthClientConfig, ToolPolicy, TransportConfig } from "./types";
import { McpUpstreamClient, validateHttpUrl } from "./upstream";
import type { UpstreamClient } from "./upstream";

type Connect = (
    config: TransportConfig,
    secrets: Record<string, string>,
    authProvider?: OAuthClientProvider
) => Promise<UpstreamClient>;

/** Listing a connection's tools rediscovers them first once they were last checked this long ago. */
const maxToolAgeMinutes = 60;

export class RevisionConflictError extends Error {}

export class ConnectionManager {
    async setToolPolicies(
        id: string,
        revision: number,
        policies: Array<ToolPolicy>
    ) {
        policies.forEach(validateToolPolicy);
        await this.transaction(async database => {
            const result = await database.query(
                "UPDATE mcp_connections SET revision=revision+1,updated_at=now() WHERE id=$1 AND revision=$2",
                [id, revision]
            );
            if (result.rowCount !== 1)
                throw new RevisionConflictError("Connection changed; reload and retry");
            await database.query("DELETE FROM tool_policies WHERE connection_id=$1", [
                id
            ]);
            for (const policy of policies) {
                await database.query(
                    "INSERT INTO tool_policies(id,connection_id,pattern,annotation,effect) VALUES($1,$2,$3,$4,$5)",
                    [
                        randomUUID(),
                        id,
                        policy.pattern ?? null,
                        policy.annotation ?? null,
                        policy.effect
                    ]
                );
            }
        });
        return { revision: revision + 1 };
    }
    private readonly clients = new Map<string, Promise<UpstreamClient>>();
    private readonly refreshes = new Map<string, Promise<void>>();
    readonly oauth: UpstreamOAuth;

    constructor(
        private readonly pool: Pool,
        private readonly vault: SecretVault,
        private readonly connect: Connect = McpUpstreamClient.connect
    ) {
        this.oauth = new UpstreamOAuth(pool, vault);
    }

    async create(input: ConnectionInput) {
        validateInput(input);
        const discovery = await this.discoverForSave(input.transport);
        const id = randomUUID();
        const namespace = input.namespace ?? namespaceOf(input.displayName);
        await this.transaction(async database => {
            await database.query(
                `INSERT INTO mcp_connections
          (id, organization_id, display_name, namespace, transport,
           transport_config, state, registry_source_id, registry_server_id, registry_version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [
                    id,
                    input.organizationId,
                    input.displayName,
                    namespace,
                    input.transport.kind,
                    input.transport,
                    input.state,
                    input.registry?.sourceId ?? null,
                    input.registry?.serverId ?? null,
                    input.registry?.version ?? null
                ]
            );
            await this.replaceChildren(database, id, input);
            await this.replaceDiscovery(database, id, discovery);
        });
        return { id, namespace, revision: 1, tools: discovery.tools };
    }

    async edit(
        id: string,
        expectedRevision: number,
        input: ConnectionInput,
        userId?: string
    ) {
        validateInput(input);
        // Renaming or changing Group access must not depend on the upstream
        // accepting whoever is editing, so only rediscover when it could differ.
        const discovery = (await this.upstreamUnchanged(id, input))
            ? undefined
            : await this.discover(
                id,
                input.transport,
                userId,
                input.state === "disabled"
            );
        await this.transaction(async database => {
            const result = await database.query(
                `UPDATE mcp_connections SET display_name=$1, transport=$2,
          transport_config=$3, state=$4, revision=revision+1, updated_at=now(),
          registry_source_id=$5, registry_server_id=$6, registry_version=$7
         WHERE id=$8 AND revision=$9`,
                [
                    input.displayName,
                    input.transport.kind,
                    input.transport,
                    input.state,
                    input.registry?.sourceId ?? null,
                    input.registry?.serverId ?? null,
                    input.registry?.version ?? null,
                    id,
                    expectedRevision
                ]
            );
            if (result.rowCount !== 1)
                throw new RevisionConflictError("Connection changed; reload and retry");
            await this.replaceChildren(database, id, input);
            if (discovery)
                await this.replaceDiscovery(database, id, discovery);
        });
        if (discovery)
            await this.restartConnection(id);
        return { id, revision: expectedRevision + 1, tools: discovery?.tools };
    }

    private async upstreamUnchanged(id: string, input: ConnectionInput) {
        const result = await this.pool.query<{ unchanged: boolean; }>(
            "SELECT transport_config=$2::jsonb AND state=$3 AS unchanged FROM mcp_connections WHERE id=$1",
            [id, JSON.stringify(input.transport), input.state]
        );
        return result.rows[0]?.unchanged ?? false;
    }

    async clone(id: string, displayName: string, namespace?: string) {
        const result = await this.pool.query(
            `SELECT organization_id, transport_config FROM mcp_connections WHERE id=$1`,
            [id]
        );
        const source = result.rows[0];
        if (!source)
            throw new Error("Connection not found");
        const groups = await this.pool.query(
            "SELECT group_id FROM connection_groups WHERE connection_id=$1",
            [id]
        );
        const policies = await this.pool.query(
            "SELECT pattern, annotation, effect FROM tool_policies WHERE connection_id=$1",
            [id]
        );
        return this.create({
            organizationId: source.organization_id as string,
            displayName,
            ...(namespace ? { namespace } : {}),
            transport: source.transport_config as TransportConfig,
            state: "enabled",
            groupIds: groups.rows.map(row => row.group_id as string),
            policies: policies.rows.map(policyFromRow)
        });
    }

    async setEnabled(id: string, enabled: boolean) {
        const result = await this.pool.query(
            `UPDATE mcp_connections SET state=$1, revision=revision+1, updated_at=now()
       WHERE id=$2 RETURNING revision`,
            [enabled ? "enabled" : "disabled", id]
        );
        if (!result.rows[0])
            throw new Error("Connection not found");
        await this.restartConnection(id);
        return result.rows[0].revision as number;
    }

    /**
     * Grants or removes one Group's access. The revision still advances so an
     * edit form opened before this change conflicts instead of restoring the
     * old Group access.
     */
    async setGroupAccess(id: string, groupId: string, granted: boolean) {
        await this.transaction(async database => {
            const result = await database.query(
                "UPDATE mcp_connections SET revision=revision+1,updated_at=now() WHERE id=$1",
                [id]
            );
            if (result.rowCount !== 1)
                throw new Error("Connection not found");
            await database.query(
                granted
                    ? "INSERT INTO connection_groups(connection_id,group_id) VALUES($1,$2) ON CONFLICT DO NOTHING"
                    : "DELETE FROM connection_groups WHERE connection_id=$1 AND group_id=$2",
                [id, groupId]
            );
        });
    }

    /**
     * Removes a connection together with its Accounts, Tool Policies, Group
     * access, and tool inventory. Audit records keep their history.
     */
    async delete(id: string) {
        const result = await this.pool.query(
            "DELETE FROM mcp_connections WHERE id=$1",
            [id]
        );
        if (result.rowCount !== 1)
            throw new Error("Connection not found");
        await this.restartConnection(id);
    }

    async addAccount(input: {
        connectionId: string;
        kind: "shared" | "personal";
        ownerUserId?: string;
        displayName: string;
        secrets?: Record<string, string>;
        variables?: Record<string, string>;
    }): Promise<AccountSummary> {
        if ((input.kind === "personal") !== Boolean(input.ownerUserId))
            throw new Error("Personal Accounts require exactly one owner");
        const connection = await this.pool.query(
            "SELECT namespace FROM mcp_connections WHERE id=$1",
            [input.connectionId]
        );
        if (!connection.rows[0])
            throw new Error("Connection not found");
        const namespace = `${connection.rows[0].namespace}_${namespaceOf(input.displayName)}`;
        // Give a useful save error; database claims also protect concurrent writes.
        const conflict = await this.pool.query(
            `SELECT 1 FROM mcp_accounts WHERE namespace=$1
       AND (kind <> $2 OR kind='shared' OR owner_user_id=$3) LIMIT 1`,
            [namespace, input.kind, input.ownerUserId ?? null]
        );
        if (conflict.rowCount) {
            throw new Error(
                "Account namespace is already in use; choose a different account name"
            );
        }
        const envelope = input.secrets
            ? await this.vault.seal(input.secrets)
            : undefined;
        const id = randomUUID();
        await this.pool.query(
            `INSERT INTO mcp_accounts
       (id, connection_id, kind, owner_user_id, display_name, namespace,
        secret_ciphertext, secret_nonce, secret_format_version, variables)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
                id,
                input.connectionId,
                input.kind,
                input.ownerUserId ?? null,
                input.displayName,
                namespace,
                envelope?.ciphertext ?? null,
                envelope?.nonce ?? null,
                envelope?.version ?? null,
                input.variables ?? {}
            ]
        );
        if (envelope)
            await this.refreshAfterAccountChange(input.connectionId, input.ownerUserId);
        return {
            id,
            connectionId: input.connectionId,
            kind: input.kind,
            ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
            displayName: input.displayName,
            namespace,
            hasSecret: Boolean(envelope)
        };
    }

    async visibleAccounts(connectionId: string, userId: string) {
        const result = await this.pool.query(
            `SELECT id, connection_id, kind, owner_user_id, display_name, namespace,
              secret_ciphertext IS NOT NULL AS has_secret, authorization_error
       FROM mcp_accounts
       WHERE connection_id=$1 AND (kind='shared' OR owner_user_id=$2)
       ORDER BY display_name`,
            [connectionId, userId]
        );
        return result.rows.map(accountSummary);
    }

    async refreshConnection(id: string, userId?: string) {
        const result = await this.pool.query(
            "SELECT transport_config FROM mcp_connections WHERE id=$1",
            [id]
        );
        if (!result.rows[0])
            throw new Error("Connection not found");
        await this.refresh(
            id,
            result.rows[0].transport_config as TransportConfig,
            userId
        );
    }

    /**
     * Rediscovers tools for those of the given connections last checked over an hour ago, waiting at most maxWaitMs.
     * Claiming a connection marks it checked, so other requests and replicas leave it alone while it refreshes;
     * requests to this replica wait for the same refresh instead.
     */
    async refreshStale(connectionIds: Array<string>, userId: string | undefined, maxWaitMs: number) {
        const claimed = await this.claimStale(connectionIds);
        claimed.forEach(connection => this.startRefresh(connection.id, connection.config, userId));

        await Promise.race([
            Promise.all(connectionIds.flatMap(id => this.refreshes.get(id) ?? [])),
            delay(maxWaitMs, undefined, { ref: false })
        ]);
    }

    async configureOAuth(
        connectionId: string,
        config: OAuthClientConfig | undefined
    ) {
        await this.oauth.configureConnection(connectionId, config);
        await this.restartConnection(connectionId);
    }

    clientMetadataDocument() {
        return this.oauth.clientMetadataDocument();
    }

    startOAuth(accountId: string, principalId: string) {
        return this.oauth.start(accountId, principalId);
    }

    async finishOAuth(
        state: string,
        code: string,
        principalId: string | undefined
    ) {
        const completed = await this.oauth.finish(state, code, principalId);
        await this.restartConnection(completed.connectionId);
        await this.refreshAfterAccountChange(completed.connectionId, principalId);
        return completed;
    }

    /** Names of an Account's stored credentials, without their values. */
    async accountSecretNames(id: string) {
        return Object.keys(withoutOAuthState(await this.accountSecrets(id)));
    }

    /**
     * Replaces an Account's credentials. A blank secret keeps the stored value of the same name.
     * Plain variables, when given, replace the stored plain variables.
     */
    async replaceAccountSecrets(
        id: string,
        secrets: Record<string, string>,
        variables?: Record<string, string>
    ) {
        const existing = await this.accountSecrets(id);
        const merged = Object.fromEntries(
            Object.entries(secrets).map(([name, value]) => [
                name,
                value === "" ? (existing[name] ?? "") : value
            ])
        );
        const envelope = await this.vault.seal(merged);
        const result = await this.pool.query(
            `UPDATE mcp_accounts SET secret_ciphertext=$1, secret_nonce=$2,
       secret_format_version=$3, variables=COALESCE($5, variables), updated_at=now(),
       authorization_error=NULL, authorization_failed_at=NULL
       WHERE id=$4 RETURNING connection_id, owner_user_id`,
            [
                envelope.ciphertext,
                envelope.nonce,
                envelope.version,
                id,
                variables ?? null
            ]
        );
        const row = result.rows[0];
        if (!row)
            throw new Error("Account not found");
        await this.restartConnection(row.connection_id as string);
        await this.refreshAfterAccountChange(row.connection_id as string, row.owner_user_id ?? undefined);
    }

    async clearAccountSecrets(id: string) {
        const result = await this.pool.query(
            `UPDATE mcp_accounts SET secret_ciphertext=null, secret_nonce=null,
       secret_format_version=null, updated_at=now(),
       authorization_error=NULL, authorization_failed_at=NULL
       WHERE id=$1 RETURNING connection_id`,
            [id]
        );
        const row = result.rows[0];
        if (!row)
            throw new Error("Account not found");
        await this.restartConnection(row.connection_id as string);
    }

    async deleteAccount(id: string) {
        const result = await this.pool.query(
            "DELETE FROM mcp_accounts WHERE id=$1 RETURNING connection_id",
            [id]
        );
        const row = result.rows[0];
        if (!row)
            throw new Error("Account not found");
        await this.restartConnection(row.connection_id as string);
    }

    async callAccountTool(
        connectionId: string,
        accountId: string | undefined,
        toolName: string,
        args: Record<string, unknown>,
        signal?: AbortSignal
    ) {
        const key = `${connectionId}:${accountId ?? "accountless"}`;
        let client = this.clients.get(key);
        if (!client) {
            client = this.openClient(connectionId, accountId);
            this.clients.set(key, client);
            client.catch(() => this.clients.delete(key));
        }
        return withTimeout(
            timeoutSignal =>
                client.then(upstream =>
                    upstream.callTool(
                        toolName,
                        args,
                        combineSignals(signal, timeoutSignal)
                    )
                ),
            signal
        ).catch(async (error: unknown) => {
            await this.noteCallFailure(connectionId, accountId, toolName, error);
            throw error;
        });
    }

    private async noteCallFailure(
        connectionId: string,
        accountId: string | undefined,
        toolName: string,
        error: unknown
    ) {
        if (error instanceof UpstreamAuthorizationRequiredError && accountId)
            await recordAuthorizationFailure(this.pool, accountId, error.message);
        logger.warn(
            asError(error),
            "Tool {Tool} on Connection {ConnectionId} failed for Account {AccountId}",
            { Tool: toolName, ConnectionId: connectionId, AccountId: accountId }
        );
    }

    async close() {
        const clients = [...this.clients.values()];
        this.clients.clear();
        await Promise.allSettled(
            clients.map(async client => (await client).close())
        );
    }

    private async probe(config: TransportConfig) {
        const client = await this.connect(config, {});
        try {
            return await withTimeout(signal => client.listTools(signal));
        } finally {
            await client.close();
        }
    }

    private async probeAccount(
        connectionId: string,
        config: TransportConfig,
        accountId: string
    ) {
        const result = await this.pool.query(
            `SELECT a.secret_ciphertext, a.secret_nonce, a.secret_format_version, a.variables,
              c.oauth_client_ciphertext IS NOT NULL AS has_oauth
       FROM mcp_accounts a JOIN mcp_connections c ON c.id=a.connection_id
       WHERE a.id=$1 AND a.connection_id=$2`,
            [accountId, connectionId]
        );
        const row = result.rows[0];
        if (!row)
            throw new Error("Account not found");
        const environment = await this.accountEnvironment(row);
        const hasOAuth = Boolean(row.has_oauth || environment.oauthTokens);
        const secrets = withoutOAuthState(environment);
        const provider = hasOAuth ? await this.oauth.provider(accountId) : undefined;
        const client = await this.connect(config, secrets, provider);
        try {
            return await withTimeout(signal => client.listTools(signal));
        } finally {
            await client.close();
        }
    }

    private async discover(
        connectionId: string,
        config: TransportConfig,
        userId?: string,
        allowFailure = false
    ): Promise<{ tools: Array<DiscoveredTool>; error?: string; }> {
        const accounts = await this.pool.query(
            `SELECT id FROM mcp_accounts
       WHERE connection_id=$1 AND secret_ciphertext IS NOT NULL
         AND (kind='shared' OR (kind='personal' AND owner_user_id=$2))
       ORDER BY CASE kind WHEN 'shared' THEN 0 ELSE 1 END, display_name, id`,
            [connectionId, userId ?? null]
        );
        const attempts: Array<() => Promise<Array<DiscoveredTool>>> = [
            ...accounts.rows.map(
                row => () => this.probeAccount(connectionId, config, row.id as string)
            ),
            () => this.probe(config)
        ];
        let firstError: unknown;
        for (const attempt of attempts) {
            try {
                return { tools: await attempt() };
            } catch (error) {
                // Keep the preferred Account's failure instead of hiding it behind
                // the final anonymous probe's inevitable authentication error.
                firstError ??= error;
            }
        }
        const message = firstError instanceof Error ? firstError.message : "Tool discovery failed";
        if (!allowFailure)
            throw new Error(message);
        return { tools: [], error: message };
    }

    private async discoverForSave(config: TransportConfig) {
        try {
            return { tools: await this.probe(config) };
        } catch (error) {
            // Accounts can only be added after the connection has been saved.
            return {
                tools: [],
                error: error instanceof Error ? error.message : "Tool discovery failed"
            };
        }
    }

    private async openClient(connectionId: string, accountId?: string) {
        const result = await this.pool.query(
            `SELECT c.transport_config, c.state,
              c.oauth_client_ciphertext IS NOT NULL AS has_oauth,
              a.secret_ciphertext, a.secret_nonce, a.secret_format_version, a.variables
       FROM mcp_connections c
       LEFT JOIN mcp_accounts a ON a.id=$2 AND a.connection_id=c.id
       WHERE c.id=$1`,
            [connectionId, accountId ?? null]
        );
        const row = result.rows[0];
        if (!row)
            throw new Error("Connection or Account not found");
        if (row.state !== "enabled")
            throw new Error("Connection is disabled");
        const environment = await this.accountEnvironment(row);
        const hasOAuth = Boolean(row.has_oauth || environment.oauthTokens);
        const secrets = withoutOAuthState(environment);
        const provider = hasOAuth && accountId ? await this.oauth.provider(accountId) : undefined;
        return this.connect(
            row.transport_config as TransportConfig,
            secrets,
            provider
        );
    }

    /** Claims each connection whose tools are stale, recording one never checked as unhealthy until its refresh finishes. */
    private async claimStale(connectionIds: Array<string>) {
        const result = await this.pool.query(
            `WITH stale AS (
         SELECT c.id FROM mcp_connections c LEFT JOIN connection_health h ON h.connection_id=c.id
         WHERE c.id=ANY($1) AND (h.checked_at IS NULL OR h.checked_at < now() - make_interval(mins => $2)))
       , claimed AS (
         INSERT INTO connection_health (connection_id, healthy) SELECT id, false FROM stale
         ON CONFLICT (connection_id) DO UPDATE SET checked_at=now()
         WHERE connection_health.checked_at < now() - make_interval(mins => $2)
         RETURNING connection_id)
       SELECT c.id, c.transport_config FROM claimed JOIN mcp_connections c ON c.id=claimed.connection_id`,
            [connectionIds, maxToolAgeMinutes]
        );
        return result.rows.map(row => ({ id: row.id as string, config: row.transport_config as TransportConfig }));
    }

    private startRefresh(id: string, config: TransportConfig, userId: string | undefined) {
        // A failed refresh is recorded as the connection's health.
        const refresh = this.refresh(id, config, userId)
            .catch(() => undefined)
            .finally(() => this.refreshes.delete(id));
        this.refreshes.set(id, refresh);
    }

    /** New credentials may reveal tools, but failing to discover them does not undo the Account change. */
    private async refreshAfterAccountChange(connectionId: string, userId: string | undefined) {
        const result = await this.pool.query(
            "SELECT transport_config FROM mcp_connections WHERE id=$1 AND state='enabled'",
            [connectionId]
        );
        const row = result.rows[0];
        if (row) {
            // A failed refresh is recorded as the connection's health.
            await this.refresh(connectionId, row.transport_config as TransportConfig, userId).catch(() => undefined);
        }
    }

    private async refresh(id: string, config: TransportConfig, userId?: string) {
        try {
            const { tools } = await this.discover(id, config, userId);
            await this.transaction(async database => {
                // Refreshes and edits replace the same tools, so they take turns.
                await database.query("SELECT 1 FROM mcp_connections WHERE id=$1 FOR NO KEY UPDATE", [id]);
                await database.query(
                    "DELETE FROM connection_tools WHERE connection_id=$1",
                    [id]
                );
                await insertTools(database, id, tools);
                await database.query(
                    `INSERT INTO connection_health (connection_id, healthy, error)
           VALUES ($1,true,null) ON CONFLICT (connection_id) DO UPDATE
           SET checked_at=now(), healthy=true, error=null`,
                    [id]
                );
            });
        } catch (error) {
            logger.warn(
                asError(error),
                "Tool discovery failed for Connection {ConnectionId}",
                { ConnectionId: id }
            );
            await this.pool.query(
                `INSERT INTO connection_health (connection_id, healthy, error)
         VALUES ($1,false,$2) ON CONFLICT (connection_id) DO UPDATE
         SET checked_at=now(), healthy=false, error=$2`,
                [id, error instanceof Error ? error.message : "Unknown error"]
            );
            throw error;
        }
    }

    private async recordHealth(
        database: PoolClient,
        id: string,
        healthy: boolean,
        error: string | null
    ) {
        await database.query(
            `INSERT INTO connection_health (connection_id, healthy, error)
       VALUES ($1,$2,$3) ON CONFLICT (connection_id) DO UPDATE
       SET checked_at=now(), healthy=$2, error=$3`,
            [id, healthy, error]
        );
    }

    private async replaceChildren(
        database: PoolClient,
        id: string,
        input: ConnectionInput
    ) {
        await database.query(
            "DELETE FROM connection_groups WHERE connection_id=$1",
            [id]
        );
        await database.query("DELETE FROM tool_policies WHERE connection_id=$1", [
            id
        ]);
        for (const groupId of input.groupIds) {
            await database.query(
                "INSERT INTO connection_groups (connection_id, group_id) VALUES ($1,$2)",
                [id, groupId]
            );
        }
        for (const policy of input.policies) {
            await database.query(
                `INSERT INTO tool_policies (id, connection_id, pattern, annotation, effect)
         VALUES ($1,$2,$3,$4,$5)`,
                [
                    randomUUID(),
                    id,
                    policy.pattern ?? null,
                    policy.annotation ?? null,
                    policy.effect
                ]
            );
        }
    }

    private async replaceDiscovery(
        database: PoolClient,
        id: string,
        discovery: { tools: Array<DiscoveredTool>; error?: string; }
    ) {
        await database.query(
            "DELETE FROM connection_tools WHERE connection_id=$1",
            [id]
        );
        await insertTools(database, id, discovery.tools);
        await this.recordHealth(
            database,
            id,
            !discovery.error,
            discovery.error ?? null
        );
    }

    /** An Account's plain variables overlaid with its decrypted secrets. */
    private async accountEnvironment(row: {
        variables?: Record<string, string> | null;
        secret_ciphertext?: Uint8Array | null;
        secret_nonce?: Uint8Array | null;
        secret_format_version?: number | null;
    }): Promise<Record<string, string>> {
        const secrets = row.secret_ciphertext
            ? await this.vault.open({
                ciphertext: new Uint8Array(row.secret_ciphertext),
                nonce: new Uint8Array(row.secret_nonce ?? []),
                version: row.secret_format_version as number
            })
            : {};
        return { ...(row.variables ?? {}), ...secrets };
    }

    private async accountSecrets(id: string): Promise<Record<string, string>> {
        const result = await this.pool.query(
            "SELECT secret_ciphertext, secret_nonce, secret_format_version FROM mcp_accounts WHERE id=$1",
            [id]
        );
        const row = result.rows[0];
        if (!row)
            throw new Error("Account not found");
        if (!row.secret_ciphertext)
            return {};
        return await this.vault.open({
            ciphertext: new Uint8Array(row.secret_ciphertext),
            nonce: new Uint8Array(row.secret_nonce),
            version: row.secret_format_version as number
        });
    }

    private async restartConnection(connectionId: string) {
        const matching = [...this.clients.entries()].filter(([key]) => key.startsWith(`${connectionId}:`));
        for (const [key, client] of matching) {
            this.clients.delete(key);
            await (await client).close();
        }
    }

    private async transaction<T>(work: (client: PoolClient) => Promise<T>) {
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            const result = await work(client);
            await client.query("COMMIT");
            return result;
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    }
}

function validateInput(input: ConnectionInput) {
    if (!input.displayName.trim())
        throw new Error("Display name is required");
    if (input.namespace)
        validateNamespace(input.namespace);
    if (input.transport.kind === "streamable_http")
        validateHttpUrl(input.transport.url);
    if (input.transport.kind === "streamable_http") {
        for (const name of Object.keys(input.transport.headers ?? {}))
            validateHeaderName(name);
    }
    input.policies.forEach(validateToolPolicy);
}

function validateHeaderName(name: string) {
    const reserved = new Set([
        "connection",
        "content-length",
        "host",
        "mcp-protocol-version",
        "mcp-session-id",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade"
    ]);
    if (reserved.has(name.toLowerCase()))
        throw new Error(`Header ${name} is managed by the gateway`);
}

function namespaceOf(value: string) {
    const namespace = deriveNamespace(value);
    validateNamespace(namespace);
    return namespace;
}

function validateNamespace(value: string) {
    if (!/^[a-z][a-z0-9_]*$/.test(value)) {
        throw new Error(
            "Namespace must start with a letter and contain letters, numbers, or underscores"
        );
    }
}

async function insertTools(
    database: PoolClient,
    id: string,
    tools: Array<DiscoveredTool>
) {
    for (const tool of tools) {
        await database.query(
            `INSERT INTO connection_tools
       (connection_id, name, description, input_schema, output_schema, annotations)
       VALUES ($1,$2,$3,$4,$5,$6)`,
            [
                id,
                tool.name,
                tool.description ?? null,
                tool.inputSchema,
                tool.outputSchema ?? null,
                tool.annotations ?? null
            ]
        );
    }
}

function accountSummary(row: Record<string, unknown>): AccountSummary {
    return {
        id: row.id as string,
        connectionId: row.connection_id as string,
        kind: row.kind as "shared" | "personal",
        ...(row.owner_user_id ? { ownerUserId: row.owner_user_id as string } : {}),
        displayName: row.display_name as string,
        namespace: row.namespace as string,
        hasSecret: row.has_secret as boolean,
        ...(row.authorization_error
            ? { authorizationError: row.authorization_error as string }
            : {})
    };
}

async function withTimeout<T>(
    work: (signal: AbortSignal) => Promise<T>,
    parent?: AbortSignal
) {
    const controller = new AbortController();
    const abort = () => controller.abort(parent?.reason);
    parent?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => controller.abort(), 60_000);
    try {
        return await work(controller.signal);
    } finally {
        clearTimeout(timeout);
        parent?.removeEventListener("abort", abort);
    }
}

function combineSignals(left: AbortSignal | undefined, right: AbortSignal) {
    return left ? AbortSignal.any([left, right]) : right;
}
