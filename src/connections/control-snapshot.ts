import type { Pool } from "pg";
import { may } from "../auth/authorization";
import type { PrincipalAuthorization } from "../auth/authorization";
import { findBundledMcp } from "./bundled-mcps";
import { evaluateToolPolicy, policyFromRow } from "./policy";
import { connectionReadiness } from "./readiness";
import type { OAuthClientSummary, TransportConfig } from "./types";

export async function connectionSnapshot(
    pool: Pool,
    authorization: PrincipalAuthorization,
    url: URL,
    auditRows: (pool: Pool, url: URL) => Promise<{ rows: Array<unknown>; }>,
    oauthConfiguration?: (id: string) => Promise<OAuthClientSummary | undefined>,
    accountSecretNames?: (id: string) => Promise<Array<string>>,
    oauthRedirectUri?: string
) {
    const canConnections = may(authorization, "manage_connections");
    const canAccounts = may(authorization, "manage_accounts");
    const canAudit = may(authorization, "view_audit");
    const organization = await pool.query<{ id: string; }>(
        "SELECT id FROM organizations LIMIT 1"
    );
    const organizationId = organization.rows[0]?.id;
    const [connections, accounts, sources, settings, audit] = await Promise.all([
        pool.query(
            `SELECT * FROM (SELECT c.id,c.display_name,c.namespace,c.transport,c.transport_config,c.state,c.revision,
      c.registry_server_id,c.registry_version,h.healthy,h.error,h.checked_at,
      COALESCE(array_agg(DISTINCT cg.group_id) FILTER (WHERE cg.group_id IS NOT NULL),'{}') group_ids,
      EXISTS (SELECT 1 FROM connection_groups access_cg JOIN group_memberships access_gm ON access_gm.group_id=access_cg.group_id
        WHERE access_cg.connection_id=c.id AND access_gm.principal_id=$2) group_access,
      EXISTS (SELECT 1 FROM mcp_accounts a WHERE a.connection_id=c.id) has_accounts,
      EXISTS (SELECT 1 FROM connection_tools t WHERE t.connection_id=c.id) has_tools
      FROM mcp_connections c LEFT JOIN connection_groups cg ON cg.connection_id=c.id
      LEFT JOIN connection_health h ON h.connection_id=c.id
      GROUP BY c.id,h.healthy,h.error,h.checked_at) visible
      WHERE $1 OR group_access ORDER BY display_name`,
            [canConnections || canAccounts, authorization.id]
        ),
        pool.query<ListedAccount & { connection_id: string; }>(
            `SELECT connection_id,id,kind,display_name,secret_ciphertext IS NOT NULL has_secret,authorization_error
      FROM mcp_accounts WHERE kind='shared' OR owner_user_id=$1 ORDER BY display_name`,
            [authorization.id]
        ),
        canConnections
            ? pool.query(
                "SELECT id,display_name,base_url,is_official FROM registry_sources ORDER BY is_official DESC,display_name"
            )
            : Promise.resolve({ rows: [] }),
        pool.query(
            "SELECT audit_retention_days FROM gateway_settings WHERE singleton"
        ),
        canAudit ? auditRows(pool, url) : Promise.resolve({ rows: [] })
    ]);
    const detailId = url.searchParams.get("connection");
    const detail = detailId
        ? await connectionDetail(
            pool,
            detailId,
            authorization.id,
            canConnections || canAccounts,
            canAccounts,
            canConnections ? oauthConfiguration : undefined,
            accountSecretNames
        )
        : undefined;
    return Response.json({
        authorization: {
            administrator: authorization.administrator,
            capabilities: [...authorization.capabilities]
        },
        approvalMethod: (
            await pool.query(
                "SELECT approval_method FROM users WHERE principal_id=$1",
                [authorization.id]
            )
        ).rows[0]?.approval_method,
        organizationId,
        connections: connections.rows.map(row =>
            listedConnection(
                row,
                accounts.rows
                    .filter(account => account.connection_id == row.id)
                    .map(({ connection_id: _, ...account }) => account),
                canAccounts
            )
        ),
        registrySources: sources.rows,
        auditRetentionDays: settings.rows[0]?.audit_retention_days ?? 90,
        audit: audit.rows,
        oauthRedirectUri: canConnections ? oauthRedirectUri : undefined,
        detail
    });
}

/** The viewing User's Shared and own Personal Accounts, enough to say which work without opening the connection. */
type ListedAccount = {
    id: string;
    kind: "shared" | "personal";
    display_name: string;
    has_secret: boolean;
    authorization_error: string | null;
};

function listedConnection(
    {
        transport_config,
        group_access,
        has_accounts,
        has_tools,
        ...connection
    }: Record<string, unknown>,
    accounts: Array<ListedAccount>,
    canAccounts: boolean
) {
    return {
        ...connection,
        icon: findBundledMcp(
            scrubTransport(transport_config as TransportConfig)
        )?.icon,
        accounts,
        readiness: connectionReadiness({
            enabled: connection.state == "enabled",
            groupAccess: Boolean(group_access),
            hasAccounts: Boolean(has_accounts),
            usableAccountCount: accounts.filter(account => account.has_secret && !account.authorization_error).length,
            // Personal Accounts listed here are always the viewer's own.
            reauthorizableAccountCount: accounts.filter(account => account.authorization_error && (account.kind == "personal" || canAccounts)).length,
            hasTools: Boolean(has_tools)
        })
    };
}

async function connectionDetail(
    pool: Pool,
    id: string,
    userId: string,
    canViewAll: boolean,
    canAccounts: boolean,
    oauthConfiguration?: (id: string) => Promise<OAuthClientSummary | undefined>,
    accountSecretNames?: (id: string) => Promise<Array<string>>
) {
    const [connection, policies, tools, accounts] = await Promise.all([
        pool.query(
            `SELECT id,display_name,namespace,transport,transport_config,state,revision,
       registry_source_id,registry_server_id,registry_version,
       oauth_client_ciphertext IS NOT NULL has_oauth,
       ARRAY(SELECT group_id FROM connection_groups WHERE connection_id=c.id) group_ids,
       EXISTS (SELECT 1 FROM connection_groups cg JOIN group_memberships gm ON gm.group_id=cg.group_id WHERE cg.connection_id=c.id AND gm.principal_id=$3) personal_account_eligible
       FROM mcp_connections c WHERE id=$1 AND ($2 OR EXISTS (
         SELECT 1 FROM connection_groups cg
         JOIN group_memberships gm ON gm.group_id=cg.group_id
         WHERE cg.connection_id=c.id AND gm.principal_id=$3))`,
            [id, canViewAll, userId]
        ),
        pool.query(
            "SELECT pattern,annotation,effect FROM tool_policies WHERE connection_id=$1 ORDER BY pattern",
            [id]
        ),
        pool.query(
            "SELECT name,description,input_schema,output_schema,annotations FROM connection_tools WHERE connection_id=$1 ORDER BY name",
            [id]
        ),
        pool.query(
            `SELECT id,kind,owner_user_id,display_name,namespace,variables,secret_ciphertext IS NOT NULL has_secret,
              authorization_error,authorization_failed_at
      FROM mcp_accounts WHERE connection_id=$1 AND (kind='shared' OR owner_user_id=$2) ORDER BY display_name`,
            [id, userId]
        )
    ]);
    const row = connection.rows[0];
    if (!row)
        return undefined;
    const transport = scrubTransport(row.transport_config as TransportConfig);
    return {
        ...row,
        transport_config: transport,
        oauth_application: row.has_oauth
            ? await oauthConfiguration?.(id)
            : undefined,
        policies: policies.rows.map(policyFromRow),
        tools: tools.rows.map(tool => ({
            ...tool,
            policy: evaluateToolPolicy(
                policies.rows.map(policyFromRow),
                tool.name as string,
                tool.annotations ?? undefined
            )
        })),
        // Plain variables and secret names are shown only to whoever may reconfigure the Account; secret values never leave the server.
        accounts: await Promise.all(
            accounts.rows.map(async ({ variables, ...account }) => {
                const reconfigurable = account.kind === "shared"
                    ? canAccounts
                    : account.owner_user_id === userId;
                if (!reconfigurable)
                    return account;
                return {
                    ...account,
                    variables,
                    ...(account.has_secret && accountSecretNames
                        ? { secret_names: await accountSecretNames(account.id) }
                        : {})
                };
            })
        )
    };
}

function scrubTransport(transport: TransportConfig): TransportConfig {
    if (transport.kind === "stdio") {
        return {
            ...transport,
            ...(transport.environment
                ? {
                    environment: Object.fromEntries(
                        Object.keys(transport.environment).map(key => [key, ""])
                    )
                }
                : {})
        };
    }
    return {
        ...transport,
        ...(transport.headers
            ? {
                headers: Object.fromEntries(
                    Object.keys(transport.headers).map(key => [key, ""])
                )
            }
            : {})
    };
}
