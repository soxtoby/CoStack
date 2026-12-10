import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { loadAuthorization, may } from "../auth/authorization";
import { UpstreamAuthorizationRequiredError } from "../connections/authorization-failure";
import type { ConnectionManager } from "../connections/manager";
import { evaluateToolPolicy, policyFromRow } from "../connections/policy";
import type { ToolPolicy } from "../connections/types";
import { writeAudit } from "./audit";
import type { GatewayPrincipal, GatewayTool, GatewayToolTarget } from "./types";

export class GatewayError extends Error {
    constructor(
        message: string,
        readonly code: string,
        /** A CoStack page where the user can resolve the error themselves. */
        readonly link?: { url: URL; message: string; }
    ) {
        super(message);
    }
}

export class GatewayService {
    constructor(
        private pool: Pool,
        private connections: ConnectionManager,
        private applicationUrl: URL,
        /** Slower servers' new tools appear in a later list rather than holding up this one. */
        private toolRefreshWaitMs = 3_000
    ) {}

    close() {
        return this.connections.close();
    }

    async loadPrincipal(
        subject: string,
        clientId?: string
    ): Promise<GatewayPrincipal | undefined> {
        const result = await this.pool.query(
            `SELECT p.id, p.organization_id, p.kind, p.display_name, p.disabled_at,
              u.approval_method
       FROM principals p LEFT JOIN users u ON u.principal_id=p.id
       LEFT JOIN service_accounts sa ON sa.principal_id=p.id
       WHERE (p.id=$1 OR ($2::text IS NOT NULL AND sa.oauth_client_id=$2))
       LIMIT 1`,
            [subject, clientId ?? null]
        );
        const row = result.rows[0];
        if (!row || row.disabled_at)
            return undefined;
        return {
            id: row.id as string,
            organizationId: row.organization_id as string,
            kind: row.kind,
            displayName: row.display_name as string,
            ...(row.approval_method ? { approvalMethod: row.approval_method } : {})
        };
    }

    /** Rediscovers the principal's outdated tools before they are listed. */
    async refreshStaleTools(principal: GatewayPrincipal) {
        await this.connections.refreshStale(
            await this.accessibleConnectionIds(principal),
            principal.kind == "user" ? principal.id : undefined,
            this.toolRefreshWaitMs
        );
    }

    /** Matches accessibleTools, but includes connections with no tools yet. */
    private async accessibleConnectionIds(principal: GatewayPrincipal) {
        const result = await this.pool.query(
            `SELECT DISTINCT c.id FROM mcp_connections c
       JOIN connection_groups cg ON cg.connection_id=c.id
       JOIN group_memberships gm ON gm.group_id=cg.group_id AND gm.principal_id=$1
       WHERE c.organization_id=$2 AND c.state='enabled'
         AND (EXISTS (SELECT 1 FROM mcp_accounts a WHERE a.connection_id=c.id
                AND (a.kind='shared' OR (a.kind='personal' AND a.owner_user_id=$1)))
           OR NOT EXISTS (SELECT 1 FROM mcp_accounts any_account WHERE any_account.connection_id=c.id))`,
            [principal.id, principal.organizationId]
        );
        return result.rows.map(row => row.id as string);
    }

    async accessibleTools(
        principal: GatewayPrincipal
    ): Promise<Array<GatewayTool>> {
        const result = await this.pool.query(
            `SELECT c.id connection_id, c.display_name connection_name, c.namespace connection_namespace,
              t.name tool_name, t.description, t.input_schema, t.output_schema, t.annotations,
              h.healthy, h.error health_error,
              a.id account_id, a.display_name account_name, a.namespace account_namespace, a.kind account_kind,
              a.authorization_error account_error,
              p.pattern, p.annotation, p.effect
       FROM mcp_connections c
       JOIN connection_groups cg ON cg.connection_id=c.id
       JOIN group_memberships gm ON gm.group_id=cg.group_id AND gm.principal_id=$1
       JOIN connection_tools t ON t.connection_id=c.id
       JOIN tool_policies p ON p.connection_id=c.id
       LEFT JOIN connection_health h ON h.connection_id=c.id
       LEFT JOIN mcp_accounts a ON a.connection_id=c.id AND
         (a.kind='shared' OR (a.kind='personal' AND a.owner_user_id=$1))
       WHERE c.organization_id=$2 AND c.state='enabled'
         AND (a.id IS NOT NULL OR NOT EXISTS
           (SELECT 1 FROM mcp_accounts any_account WHERE any_account.connection_id=c.id))
       ORDER BY c.id, a.id, t.name`,
            [principal.id, principal.organizationId]
        );
        const grouped = new Map<
            string,
            { row: Record<string, unknown>; policies: Array<ToolPolicy>; }
        >();
        for (const row of result.rows) {
            const key = `${row.connection_id}:${row.account_id ?? ""}:${row.tool_name}`;
            const item: {
                row: Record<string, unknown>;
                policies: Array<ToolPolicy>;
            } = grouped.get(key) ?? { row, policies: [] };
            item.policies.push(policyFromRow(row));
            grouped.set(key, item);
        }
        const tools = [...grouped.values()].flatMap(({ row, policies }) => {
            const policy = evaluateToolPolicy(
                policies,
                row.tool_name as string,
                row.annotations ?? undefined
            );
            if (policy === "block")
                return [];
            const namespace = (row.account_namespace
                ?? row.connection_namespace) as string;
            const qualifiedName = `${namespace}__${row.tool_name}`;
            return [
                {
                    qualifiedName,
                    connectionId: row.connection_id as string,
                    connectionNamespace: row.connection_namespace as string,
                    ...(row.account_id ? { accountId: row.account_id as string } : {}),
                    ...(row.account_kind
                        ? { accountKind: row.account_kind as "personal" | "shared" }
                        : {}),
                    ...(row.account_namespace
                        ? { accountNamespace: row.account_namespace as string }
                        : {}),
                    connectionName: row.connection_name as string,
                    ...(row.account_name
                        ? { accountName: row.account_name as string }
                        : {}),
                    toolName: row.tool_name as string,
                    ...(row.description
                        ? { description: row.description as string }
                        : {}),
                    inputSchema: row.input_schema as Record<string, unknown>,
                    ...(row.annotations
                        ? {
                            annotations: row.annotations
                        }
                        : {}),
                    ...(row.output_schema
                        ? { outputSchema: row.output_schema as Record<string, unknown> }
                        : {}),
                    policy,
                    available: row.healthy !== false && !row.account_error,
                    ...(row.health_error
                        ? { healthError: row.health_error as string }
                        : {}),
                    ...(row.account_error
                        ? { accountError: row.account_error as string }
                        : {})
                } satisfies GatewayTool
            ];
        });
        return tools;
    }

    async resolve(
        principal: GatewayPrincipal,
        target: string | GatewayToolTarget
    ) {
        const tools = await this.accessibleTools(principal);
        const matches = tools.filter(tool =>
            typeof target === "string"
                ? tool.qualifiedName === target
                : tool.connectionId === target.connectionId
                    && tool.accountId === target.accountId
                    && tool.toolName === target.toolName
        );
        if (matches.length !== 1) {
            throw new GatewayError(
                "Tool is unavailable or not authorized",
                "tool_not_found"
            );
        }
        return matches[0]!;
    }

    async call(
        principal: GatewayPrincipal,
        target: string | GatewayToolTarget,
        args: Record<string, unknown>,
        path: "ordinary" | "approved",
        clientId?: string,
        signal?: AbortSignal
    ) {
        const started = performance.now();
        let tool: GatewayTool | undefined;
        try {
            tool = await this.resolve(principal, target);
            // Discovery health may come from an anonymous background probe; it
            // cannot determine whether the selected Account can execute a tool.
            if (tool.policy === "require_approval") {
                if (principal.kind === "service_account") {
                    throw new GatewayError(
                        "Service Accounts cannot use approval-required tools",
                        "approval_unavailable"
                    );
                }
                if (
                    principal.approvalMethod === "client_managed"
                    && path !== "approved"
                ) {
                    throw new GatewayError(
                        "Client approval is required",
                        "client_approval_required"
                    );
                }
                if (
                    principal.approvalMethod !== "client_managed"
                    && path !== "approved"
                ) {
                    throw new GatewayError(
                        "Client approval is required",
                        "gateway_approval_required"
                    );
                }
            } else if (path === "approved") {
                throw new GatewayError(
                    "This tool does not require approval",
                    "approval_not_required"
                );
            }
            const result = await this.connections.callAccountTool(
                tool.connectionId,
                tool.accountId,
                tool.toolName,
                args,
                signal
            );
            await this.audit(
                principal,
                tool,
                clientId,
                "success",
                performance.now() - started
            );
            return result;
        } catch (error) {
            const failure = tool
                ? await this.explainFailure(principal, tool, error)
                : error;
            await this.audit(
                principal,
                tool,
                clientId,
                "failure",
                performance.now() - started,
                failure instanceof GatewayError ? failure.code : "upstream_error"
            );
            throw failure;
        }
    }

    /** Tells the agent how its user can get an Account working again, so they need not hunt for it in CoStack. */
    private async explainFailure(
        principal: GatewayPrincipal,
        tool: GatewayTool,
        error: unknown
    ) {
        if (
            !(error instanceof UpstreamAuthorizationRequiredError)
            || !tool.accountId
        ) {
            return error;
        }

        const account = `Account "${tool.accountName}" on ${tool.connectionName}`;
        if (await this.canReauthorize(principal, tool)) {
            const url = reauthorizationUrl(this.applicationUrl, tool.connectionId, tool.accountId);
            return new GatewayError(
                `${error.message}\nGive the user this link to re-authorize ${account}, then retry when they're done: ${url}`,
                "reauthorization_required",
                { url, message: `Re-authorize ${account} in CoStack.` }
            );
        } else {
            return new GatewayError(
                `${error.message}\n${account} must be re-authorized in CoStack by a user who manages shared Accounts.`,
                "reauthorization_required"
            );
        }
    }

    /** Matches who may sign in again or replace the credentials; a Service Account has no browser session to do either. */
    private async canReauthorize(principal: GatewayPrincipal, tool: GatewayTool) {
        if (principal.kind == "service_account")
            return false;
        // The catalog holds only the principal's own Personal Accounts.
        if (tool.accountKind == "personal")
            return true;

        const authorization = await loadAuthorization(principal.id, this.pool);
        return !!authorization && may(authorization, "manage_accounts");
    }

    async createApproval(
        principal: GatewayPrincipal,
        tool: GatewayTool,
        args: Record<string, unknown>
    ) {
        const id = randomUUID(),
            nonce = randomUUID();
        await this.pool.query(
            `INSERT INTO approval_requests
       (id,principal_id,connection_id,account_id,tool_name,arguments_hash,policy_effect,nonce,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'require_approval',$7,now()+interval '5 minutes')`,
            [
                id,
                principal.id,
                tool.connectionId,
                tool.accountId ?? null,
                tool.toolName,
                hashArguments(args),
                nonce
            ]
        );
        return { id, nonce };
    }

    async consumeApproval(
        principal: GatewayPrincipal,
        id: string,
        nonce: string,
        tool: GatewayTool,
        args: Record<string, unknown>
    ) {
        const result = await this.pool.query(
            `UPDATE approval_requests SET consumed_at=now()
       WHERE id=$1 AND nonce=$2 AND principal_id=$3 AND connection_id=$4
         AND account_id IS NOT DISTINCT FROM $5 AND tool_name=$6 AND arguments_hash=$7
         AND policy_effect='require_approval' AND consumed_at IS NULL AND expires_at>now()
       RETURNING id`,
            [
                id,
                nonce,
                principal.id,
                tool.connectionId,
                tool.accountId ?? null,
                tool.toolName,
                hashArguments(args)
            ]
        );
        if (!result.rows[0]) {
            throw new GatewayError(
                "Approval is invalid, expired, or already used",
                "invalid_approval"
            );
        }
    }

    private audit(
        principal: GatewayPrincipal,
        tool: GatewayTool | undefined,
        clientId: string | undefined,
        outcome: string,
        duration: number,
        errorCode?: string
    ) {
        return writeAudit(this.pool, {
            organizationId: principal.organizationId,
            principalId: principal.id,
            principalDisplayName: principal.displayName,
            ...(clientId ? { clientId } : {}),
            ...(tool
                ? {
                    connectionId: tool.connectionId,
                    ...(tool.accountId ? { accountId: tool.accountId } : {}),
                    toolName: tool.toolName,
                    policy: tool.policy
                }
                : {}),
            outcome,
            durationMs: Math.max(0, Math.round(duration)),
            ...(errorCode ? { errorCode } : {})
        });
    }
}

/** Opens the Account's Reconfigure dialog, which starts a sign-in bound to whoever opens it. */
function reauthorizationUrl(
    applicationUrl: URL,
    connectionId: string,
    accountId: string
) {
    const url = new URL("/connections", applicationUrl);
    url.searchParams.set("connection", connectionId);
    url.searchParams.set("reauthorize", accountId);
    return url;
}

function hashArguments(args: Record<string, unknown>) {
    return createHash("sha256").update(canonicalJson(args)).digest("hex");
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value))
        return `[${value.map(canonicalJson).join(",")}]`;
    if (value && typeof value === "object") {
        return `{${
            Object.entries(value as Record<string, unknown>)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
                .join(",")
        }}`;
    }
    return JSON.stringify(value);
}
