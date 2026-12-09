import type { Pool } from "pg";
import { may } from "./authorization";
import type { PrincipalAuthorization } from "./authorization";

export interface VisibleGroup {
    id: string;
    display_name: string;
    is_administrators: boolean;
    capabilities: Array<string>;
    connections: Array<{ id: string; display_name: string; }>;
}

/**
 * Lists the Groups a Principal may see. Connection managers need every Group to
 * assign Group access, but only Group managers see which Capabilities each holds
 * and which MCP Connections it grants.
 */
export async function visibleGroups(
    pool: Pool,
    authorization: PrincipalAuthorization
): Promise<Array<VisibleGroup>> {
    if (may(authorization, "manage_principals_groups")) {
        const groups = await pool.query<VisibleGroup>(`SELECT g.id,g.display_name,g.is_administrators,
      COALESCE(array_agg(gc.capability_name) FILTER (WHERE gc.capability_name IS NOT NULL), '{}') AS capabilities,
      COALESCE((SELECT json_agg(json_build_object('id',c.id,'display_name',c.display_name) ORDER BY c.display_name)
        FROM connection_groups cg JOIN mcp_connections c ON c.id=cg.connection_id WHERE cg.group_id=g.id), '[]') AS connections
      FROM groups g LEFT JOIN group_capabilities gc ON gc.group_id=g.id GROUP BY g.id ORDER BY g.is_administrators DESC,g.display_name`);
        return groups.rows;
    } else if (may(authorization, "manage_connections")) {
        const groups = await pool.query<VisibleGroup>(`SELECT id,display_name,is_administrators,'{}'::text[] AS capabilities,'[]'::json AS connections
      FROM groups ORDER BY is_administrators DESC,display_name`);
        return groups.rows;
    } else {
        return [];
    }
}
