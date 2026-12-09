import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { bundledMcps, bundledPrefill } from "../connections/bundled-mcps";
import { ConnectionForm, ConnectionsEmptyState, DeleteConnectionForm, DeleteGroupForm } from "./control-app";

test("delete confirmation spells out what is lost and what is kept", () => {
    const html = renderToStaticMarkup(
        <DeleteConnectionForm
            displayName="Linear"
            namespace="linear"
            cancel={() => {}}
            confirm={() => Promise.resolve()}
        />
    );
    expect(html).toContain("Deleting <b>Linear</b>");
    expect(html).toContain("every Shared and Personal Account");
    expect(html).toContain("credentials belonging to other Users");
    expect(html).toContain("Audit records are kept.");
    expect(html).toContain("<code>linear__*</code>");
    expect(html).toContain(">Cancel</button>");
    expect(html).toContain("Delete connection");
});

test("DeleteGroupForm states what the Group grants and that members lose it", () => {
    const html = renderToStaticMarkup(
        <DeleteGroupForm
            displayName="Ops"
            memberCount={1}
            connectionCount={2}
            cancel={() => {}}
            confirm={() => Promise.resolve()}
        />
    );

    expect(html).toContain(
        "<b>Ops</b> has 1 member and grants access to 2 MCP Connections."
    );
    expect(html).toContain("removes any Capabilities and MCP Connection access");
    expect(html).toContain("This cannot be undone.");
    expect(html).toContain(">Cancel</button>");
});

test("empty connections explain the available next step", () => {
    expect(
        renderToStaticMarkup(<ConnectionsEmptyState canAdd={true} />)
    ).toContain("Choose Add connection to get started.");
    expect(
        renderToStaticMarkup(<ConnectionsEmptyState canAdd={false} />)
    ).toContain("Ask an administrator to add a connection.");
});

test("Teams review provides a required tenant ID input before saving", () => {
    const entry = bundledMcps.find(mcp => mcp.id === "microsoft-teams")!;
    const html = renderToStaticMarkup(
        <ConnectionForm
            data={{ state: "ready" }}
            organizationId="org"
            initial={bundledPrefill(entry, "org")}
            done={() => {}}
        />
    );
    expect(html).toContain("Microsoft Entra tenant ID");
    expect(html).toContain('name="tenantId"');
    expect(html.match(/<input[^>]*name="tenantId"[^>]*>/)?.[0]).toContain(
        'required=""'
    );
});
