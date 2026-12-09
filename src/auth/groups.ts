import type { Pool } from "pg";

export async function createGroup(
    pool: Pool,
    organizationId: string,
    displayName: string
) {
    const groupName = requiredGroupName(displayName);
    await refuseTakenGroupName(groupName, () =>
        pool.query(
            "INSERT INTO groups(id,organization_id,display_name) VALUES($1,$2,$3)",
            [crypto.randomUUID(), organizationId, groupName]
        ));
}

export async function renameGroup(
    pool: Pool,
    groupId: string,
    displayName: string
) {
    const groupName = requiredGroupName(displayName);
    await refuseTakenGroupName(groupName, () =>
        pool.query("UPDATE groups SET display_name=$2 WHERE id=$1", [
            groupId,
            groupName
        ]));
}

/**
 * Deletes a Group with its memberships, Capabilities and MCP Connection access,
 * and drops it from Pre-provisioned Access. Members immediately lose whatever
 * they held only through it.
 */
export async function deleteGroup(pool: Pool, groupId: string) {
    const group = await pool.query<{ is_administrators: boolean; }>(
        "SELECT is_administrators FROM groups WHERE id=$1",
        [groupId]
    );
    if (group.rows[0]?.is_administrators)
        throw new Error("The Administrators Group cannot be deleted");

    await pool.query("DELETE FROM groups WHERE id=$1", [groupId]);
}

function requiredGroupName(displayName: string) {
    const groupName = displayName.trim();
    if (!groupName)
        throw new Error("Group name is required");
    return groupName;
}

async function refuseTakenGroupName(
    groupName: string,
    write: () => Promise<unknown>
) {
    try {
        await write();
    } catch (error) {
        if ((error as { code?: string; }).code == "23505")
            throw new Error(`A Group named ${groupName} already exists`);
        throw error;
    }
}
