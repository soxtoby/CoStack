import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { migrate } from "../database/migrate";
import { createGroup, deleteGroup, renameGroup } from "./groups";

const database = await PGlite.create();
const socket = new PGLiteSocketServer({
    db: database,
    host: "127.0.0.1",
    port: 0,
    // pg discards a connection after a failed query and reconnects before the
    // server has freed the old connection.
    maxConnections: 10
});
await socket.start();
const pool = new Pool({
    host: "127.0.0.1",
    port: Number(socket.getServerConn().split(":")[1]),
    database: "postgres",
    user: "postgres",
    max: 1
});

beforeAll(async () => {
    await migrate(pool);
    await pool.query(
        "INSERT INTO organizations(id,display_name) VALUES('org','Test')"
    );
});
afterAll(async () => {
    await pool.end();
    await Bun.sleep(10);
    await socket.stop();
    await database.close();
});

describe("createGroup", () => {
    test("a name already in use is refused with the conflicting name", async () => {
        await seedGroup("existing", "Existing");

        const result = createGroup(pool, "org", " Existing ");

        await expect(result).rejects.toThrow(
            "A Group named Existing already exists"
        );
    });
});

describe("renameGroup", () => {
    test("a new name replaces the old one without surrounding whitespace", async () => {
        await seedGroup("renamed", "Before");

        await renameGroup(pool, "renamed", "  After  ");

        expect(await groupName("renamed")).toBe("After");
    });

    test("another Group's name is refused and the Group keeps its name", async () => {
        await seedGroup("taken", "Taken");
        await seedGroup("unchanged", "Unchanged");

        const result = renameGroup(pool, "unchanged", "Taken");

        await expect(result).rejects.toThrow("A Group named Taken already exists");
        expect(await groupName("unchanged")).toBe("Unchanged");
    });
});

describe("deleteGroup", () => {
    test("members lose its Capabilities and MCP Connection access and Pre-provisioned Access stops adding it", async () => {
        await seedGroup("deleted", "Deleted");
        await seedGroupGrants("deleted");

        await deleteGroup(pool, "deleted");

        const remaining = await pool.query(
            `SELECT
        (SELECT count(*)::int FROM groups WHERE id='deleted') groups,
        (SELECT count(*)::int FROM group_memberships WHERE group_id='deleted') memberships,
        (SELECT count(*)::int FROM group_capabilities WHERE group_id='deleted') capabilities,
        (SELECT count(*)::int FROM connection_groups WHERE group_id='deleted') connections,
        (SELECT count(*)::int FROM pre_provisioned_access_groups WHERE group_id='deleted') access_groups,
        (SELECT count(*)::int FROM principals WHERE id='deleted-member') members,
        (SELECT count(*)::int FROM pre_provisioned_access WHERE id='deleted-access') access`
        );
        expect(remaining.rows).toEqual([
            {
                groups: 0,
                memberships: 0,
                capabilities: 0,
                connections: 0,
                access_groups: 0,
                members: 1,
                access: 1
            }
        ]);
    });

    test("the Administrators Group is kept and the deletion is refused", async () => {
        await pool.query(
            "INSERT INTO groups(id,organization_id,display_name,is_administrators) VALUES('administrators','org','Administrators',true)"
        );

        const result = deleteGroup(pool, "administrators");

        await expect(result).rejects.toThrow(
            "The Administrators Group cannot be deleted"
        );
        expect(await groupName("administrators")).toBe("Administrators");
    });
});

async function seedGroup(groupId: string, displayName: string) {
    await pool.query(
        "INSERT INTO groups(id,organization_id,display_name) VALUES($1,'org',$2)",
        [groupId, displayName]
    );
}

async function seedGroupGrants(groupId: string) {
    const memberId = `${groupId}-member`;
    const connectionId = `${groupId}-connection`;
    const accessId = `${groupId}-access`;
    await pool.query(
        "INSERT INTO principals(id,organization_id,kind,display_name) VALUES($1,'org','service_account','Member')",
        [memberId]
    );
    await pool.query(
        "INSERT INTO group_memberships(group_id,principal_id) VALUES($1,$2)",
        [groupId, memberId]
    );
    await pool.query(
        "INSERT INTO group_capabilities(group_id,capability_name) VALUES($1,'manage_accounts')",
        [groupId]
    );
    await pool.query(
        `INSERT INTO mcp_connections(id,organization_id,display_name,namespace,transport,transport_config,state)
     VALUES($1,'org',$1,$1,'streamable_http','{}','enabled')`,
        [connectionId]
    );
    await pool.query(
        "INSERT INTO connection_groups(connection_id,group_id) VALUES($1,$2)",
        [connectionId, groupId]
    );
    await pool.query(
        "INSERT INTO pre_provisioned_access(id,organization_id,normalized_email) VALUES($1,'org',$2)",
        [accessId, `${accessId}@example.com`]
    );
    await pool.query(
        "INSERT INTO pre_provisioned_access_groups(access_id,group_id) VALUES($1,$2)",
        [accessId, groupId]
    );
}

async function groupName(groupId: string) {
    const group = await pool.query<{ display_name: string; }>(
        "SELECT display_name FROM groups WHERE id=$1",
        [groupId]
    );
    return group.rows[0]?.display_name;
}
