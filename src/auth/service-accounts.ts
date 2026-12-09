import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";

interface ServiceAccountInput {
    organizationId: string;
    displayName: string;
    groupIds: Array<string>;
    /** The protected resource the account's OAuth client may request tokens for. */
    resource: string;
}

/**
 * Creates a Service Account with an OAuth client for the client credentials
 * grant. The secret is only returned here; the client stores its hash.
 */
export async function createServiceAccount(
    pool: Pool,
    input: ServiceAccountInput
) {
    const principalId = crypto.randomUUID();
    const clientId = `costack_${crypto.randomUUID().replaceAll("-", "")}`;
    const clientSecret = randomBytes(32).toString("base64url");
    // Matches the OAuth provider's default "hashed" client secret storage.
    const storedSecret = createHash("sha256")
        .update(clientSecret)
        .digest("base64url");

    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query(
            "INSERT INTO principals(id,organization_id,kind,display_name) VALUES($1,$2,'service_account',$3)",
            [principalId, input.organizationId, input.displayName]
        );
        await client.query(
            `INSERT INTO "oauthClient"(id,"clientId","clientSecret",disabled,"clientCredentialsScopes","redirectUris","grantTypes","createdAt","updatedAt",name,"referenceId") VALUES($1,$2,$3,false,$4,$5,$6,now(),now(),$7,$8)`,
            [
                crypto.randomUUID(),
                clientId,
                storedSecret,
                JSON.stringify(["mcp:use"]),
                JSON.stringify([]),
                JSON.stringify(["client_credentials"]),
                input.displayName,
                principalId
            ]
        );
        // The OAuth provider links dynamically registered clients to their
        // resource itself; without this link the token endpoint returns
        // invalid_target.
        await client.query(
            `INSERT INTO "oauthClientResource"(id,"clientId","resourceId","createdAt") VALUES($1,$2,$3,now())`,
            [crypto.randomUUID(), clientId, input.resource]
        );
        await client.query(
            "INSERT INTO service_accounts(principal_id,oauth_client_id) VALUES($1,$2)",
            [principalId, clientId]
        );
        for (const groupId of input.groupIds) {
            await client.query(
                "INSERT INTO group_memberships(group_id,principal_id) VALUES($1,$2)",
                [groupId, principalId]
            );
        }
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }

    return { clientId, clientSecret };
}

/**
 * Deletes a suspended Service Account and its OAuth client, which revokes any
 * tokens issued to it. Audit records keep the account's display name.
 */
export async function deleteServiceAccount(pool: Pool, principalId: string) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const deleted = await client.query<{ oauth_client_id: string | null; }>(
            `DELETE FROM principals p USING service_accounts s
       WHERE p.id=$1 AND s.principal_id=p.id AND p.disabled_at IS NOT NULL
       RETURNING s.oauth_client_id`,
            [principalId]
        );
        if (!deleted.rowCount)
            throw new Error("Suspend the Service Account before deleting it");

        await client.query('DELETE FROM "oauthClient" WHERE "clientId"=$1', [
            deleted.rows[0]?.oauth_client_id
        ]);
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}
