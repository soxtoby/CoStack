import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { ConnectionManager } from "../connections/manager";
import { SecretVault } from "../connections/secrets";
import type { DiscoveredTool } from "../connections/types";
import { migrate } from "../database/migrate";
import { createGatewayServer } from "./server";
import { GatewayService } from "./service";
import type { GatewayPrincipal } from "./types";

const database = await PGlite.create();
const socket = new PGLiteSocketServer({ db: database, host: "127.0.0.1", port: 0 });
await socket.start();
const pool = new Pool({
    host: "127.0.0.1",
    port: Number(socket.getServerConn().split(":")[1]),
    database: "postgres",
    user: "postgres",
    max: 1
});
const vault = await SecretVault.fromBase64(crypto.getRandomValues(new Uint8Array(32)).toBase64());
const principal: GatewayPrincipal = {
    id: "user",
    organizationId: "org",
    kind: "user",
    displayName: "User",
    approvalMethod: "client_managed"
};
const upstream = {
    tools: [] as Array<DiscoveredTool>,
    discoveries: 0,
    /** Discovery finishes once this settles. */
    released: Promise.resolve()
};
const manager = new ConnectionManager(pool, vault, () =>
    Promise.resolve({
        listTools: async () => {
            upstream.discoveries++;
            await upstream.released;
            return upstream.tools;
        },
        callTool: () => Promise.resolve({}),
        close: () => Promise.resolve()
    }));

beforeAll(async () => {
    await migrate(pool);
    await pool.query("INSERT INTO organizations(id,display_name) VALUES ('org','Org')");
    await pool.query("INSERT INTO principals(id,organization_id,kind,display_name) VALUES ('user','org','user','User')");
    await pool.query("INSERT INTO groups(id,organization_id,display_name) VALUES ('group','org','Readers')");
    await pool.query("INSERT INTO group_memberships(group_id,principal_id) VALUES ('group','user')");
});

beforeEach(async () => {
    await pool.query("DELETE FROM mcp_connections");
    upstream.tools = [tool("read_issue")];
    upstream.released = Promise.resolve();
    await manager.create({
        organizationId: "org",
        displayName: "Tracker",
        transport: { kind: "streamable_http", url: "https://mcp.example.test" },
        groupIds: ["group"],
        policies: [{ pattern: "*", effect: "allow" }],
        state: "enabled"
    });
    upstream.tools = [tool("read_issue"), tool("close_issue")];
    upstream.discoveries = 0;
});

afterAll(async () => {
    await manager.close();
    await pool.end();
    await Bun.sleep(10);
    await socket.stop();
    await database.close();
});

describe("tools/list", () => {
    test("when the tools were checked over an hour ago, lists the rediscovered tools", async () => {
        await checkToolsHoursAgo(2);

        const result = await listToolNames(new GatewayService(pool, manager, new URL("https://gateway.test")));

        expect(result).toEqual(["tracker.close_issue", "tracker.read_issue"]);
    });

    test("when the tools were checked within the hour, lists them without contacting the server", async () => {
        const result = await listToolNames(new GatewayService(pool, manager, new URL("https://gateway.test")));

        expect(result).toEqual(["tracker.read_issue"]);
        expect(upstream.discoveries).toBe(0);
    });

    test("when rediscovery outlasts the wait, lists the tools already known and saves the new ones later", async () => {
        await checkToolsHoursAgo(2);
        const { promise, resolve } = Promise.withResolvers<void>();
        upstream.released = promise;
        const sut = new GatewayService(pool, manager, new URL("https://gateway.test"), 10);

        const result = await listToolNames(sut);
        resolve();

        expect(result).toEqual(["tracker.read_issue"]);
        await waitForRefresh();
        expect(await listToolNames(sut)).toEqual(["tracker.close_issue", "tracker.read_issue"]);
    });

    test("when several clients list stale tools at once, rediscovers them once", async () => {
        await checkToolsHoursAgo(2);
        const sut = new GatewayService(pool, manager, new URL("https://gateway.test"));

        const results = await Promise.all([listToolNames(sut), listToolNames(sut), listToolNames(sut)]);

        expect(upstream.discoveries).toBe(1);
        expect(results).toEqual([
            ["tracker.close_issue", "tracker.read_issue"],
            ["tracker.close_issue", "tracker.read_issue"],
            ["tracker.close_issue", "tracker.read_issue"]
        ]);
    });

    test("when another replica is rediscovering the tools, lists the tools already known without rediscovering them", async () => {
        await checkToolsHoursAgo(2);
        const { promise, resolve } = Promise.withResolvers<void>();
        upstream.released = promise;
        await listToolNames(new GatewayService(pool, manager, new URL("https://gateway.test"), 10));
        let otherReplicaConnections = 0;
        const otherReplica = new ConnectionManager(pool, vault, () => {
            otherReplicaConnections++;
            return Promise.reject(new Error("Unexpected rediscovery"));
        });
        const sut = new GatewayService(pool, otherReplica, new URL("https://gateway.test"), 10);

        const result = await listToolNames(sut);
        resolve();

        expect(result).toEqual(["tracker.read_issue"]);
        expect(otherReplicaConnections).toBe(0);
        await waitForRefresh();
    });
});

function tool(toolName: string): DiscoveredTool {
    return { name: toolName, inputSchema: { type: "object" } };
}

async function checkToolsHoursAgo(hours: number) {
    await pool.query("UPDATE connection_health SET checked_at=now() - make_interval(hours => $1)", [hours]);
}

/** Waits for the refresh the shared manager has in flight; its claim keeps this from starting another. */
async function waitForRefresh() {
    const connectionIds = (await pool.query("SELECT id FROM mcp_connections")).rows.map(row => row.id as string);
    await manager.refreshStale(connectionIds, principal.id, 60_000);
}

async function listToolNames(service: GatewayService) {
    const server = createGatewayServer(service, principal);
    const client = new Client({ name: "tool-refresh-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
        return (await client.listTools()).tools.map(listed => listed.name).sort();
    } finally {
        await client.close();
        await server.close();
    }
}
