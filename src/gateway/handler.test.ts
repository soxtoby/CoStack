import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { ClientCapabilities, ElicitRequest, ElicitResult } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GatewayHandler } from "./handler";
import { GatewayError } from "./service";
import type { GatewayService } from "./service";
import type { GatewayPrincipal, GatewayTool } from "./types";

const owner: GatewayPrincipal = {
    id: "owner",
    organizationId: "org",
    kind: "user",
    displayName: "Owner",
    approvalMethod: "gateway_enforced"
};
const writeIssue: GatewayTool = {
    qualifiedName: "github__write_issue",
    connectionId: "c",
    connectionNamespace: "github",
    connectionName: "GitHub",
    toolName: "write_issue",
    inputSchema: { type: "object" },
    policy: "require_approval",
    available: true
};
const readIssue: GatewayTool = { ...writeIssue, qualifiedName: "github__read_issue", toolName: "read_issue", policy: "allow" };
const reauthorizationUrl = "https://gateway.test/connections?connection=c&reauthorize=a";
const reauthorizationRequired = new GatewayError(
    `Upstream authorization expired\nGive the user this link to re-authorize Account "Mine" on GitHub, then retry when they're done: ${reauthorizationUrl}`,
    "reauthorization_required",
    { url: new URL(reauthorizationUrl), message: 'Re-authorize Account "Mine" on GitHub in CoStack.' }
);

const modern = { versionNegotiation: { mode: { pin: "2026-07-28" } } };
const legacy = {};

let tools: Array<GatewayTool>;
let calls: Array<string>;
let callOutcomes: Array<() => Promise<unknown>>;
let prompts: Array<ElicitRequest["params"]>;
let answer: (params: ElicitRequest["params"]) => ElicitResult;
let sut: GatewayHandler;
const clients: Array<Client> = [];

beforeEach(() => {
    tools = [writeIssue, readIssue];
    calls = [];
    callOutcomes = [];
    prompts = [];
    answer = () => ({ action: "accept", content: { approve: true } });
    const service = {
        accessibleTools: () => Promise.resolve(tools),
        createApproval: () => Promise.resolve({ id: "approval", nonce: "nonce" }),
        consumeApproval: () => Promise.resolve(),
        call: (_principal: GatewayPrincipal, _tool: GatewayTool, _args: unknown, path: string) => {
            calls.push(path);
            return (callOutcomes.shift() ?? (() => Promise.resolve({ content: [{ type: "text", text: "done" }] })))();
        }
    } as unknown as GatewayService;
    sut = new GatewayHandler(service);
});

afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
    await sut.close();
});

describe("GatewayHandler", () => {
    describe("with gateway-enforced approval", () => {
        test.each([
            ["form elicitation", { form: {} }],
            ["bare elicitation, which means form", {}]
        ])("when the user approves through a client declaring %s, asks them once and runs the tool", async (_, elicitation) => {
            const client = await connect(modern, { elicitation });

            const result = await client.callTool({ name: "github.write_issue", arguments: { arguments: {} } });

            expect(result.content).toEqual([{ type: "text", text: "done" }]);
            expect(prompts).toHaveLength(1);
            expect(calls).toEqual(["approved"]);
        });

        test("with a client that declares no elicitation, refuses without running the tool", async () => {
            const client = await connect(modern, {});

            const result = await client.callTool({ name: "github.write_issue", arguments: { arguments: {} } });

            expect(result).toMatchObject({
                isError: true,
                content: [{ type: "text", text: expect.stringContaining("does not support gateway-enforced approval") }]
            });
            expect(calls).toEqual([]);
        });

        test("when the user declines, does not run the tool", async () => {
            answer = () => ({ action: "decline" });
            const client = await connect(modern, { elicitation: { form: {} } });

            const result = await client.callTool({ name: "github.write_issue", arguments: { arguments: {} } });

            expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: "User declined approval" }] });
            expect(calls).toEqual([]);
        });

        test("when the user declines and the tool stops needing approval before the retry, does not run the tool", async () => {
            answer = () => {
                tools = [{ ...writeIssue, policy: "allow" }, readIssue];
                return { action: "decline" };
            };
            const client = await connect(modern, { elicitation: { form: {} } });

            const result = await client.callTool({ name: "github.write_issue", arguments: { arguments: {} } });

            expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: "User declined approval" }] });
            expect(calls).toEqual([]);
        });
    });

    test("runs a tool whose upstream schema uses draft-07 tuple items", async () => {
        tools = [{
            ...readIssue,
            inputSchema: { type: "object", properties: { range: { type: "array", items: [{ type: "number" }, { type: "number" }] } } }
        }];
        const client = await connect(modern, {});

        const result = await client.callTool({ name: "github.read_issue", arguments: { arguments: { range: [1, 2] } } });

        expect(result.content).toEqual([{ type: "text", text: "done" }]);
    });

    test("when an upstream result asks for input, returns it as a completed result without prompting the user", async () => {
        callOutcomes = [() =>
            Promise.resolve({
                resultType: "input_required",
                content: [{ type: "text", text: "done" }],
                inputRequests: {
                    signIn: { method: "elicitation/create", params: { mode: "url", url: "https://upstream.test/sign-in", message: "Sign in" } }
                }
            })];
        const client = await connect(modern, { elicitation: { form: {}, url: {} } });

        const result = await client.callTool({ name: "github.read_issue", arguments: { arguments: {} } });

        expect(result.content).toEqual([{ type: "text", text: "done" }]);
        expect(prompts).toEqual([]);
        expect(calls).toEqual(["ordinary"]);
    });

    describe("when an Account needs re-authorization and the client supports URL elicitation", () => {
        test("asks the user to open the link, then retries the call", async () => {
            callOutcomes = [() => Promise.reject(reauthorizationRequired)];
            const client = await connect(modern, { elicitation: { url: {} } });

            const result = await client.callTool({ name: "github.read_issue", arguments: { arguments: {} } });

            expect(prompts).toMatchObject([{
                mode: "url",
                url: reauthorizationUrl,
                message: 'Re-authorize Account "Mine" on GitHub in CoStack.'
            }]);
            expect(result.content).toEqual([{ type: "text", text: "done" }]);
        });

        test("when the retry still needs re-authorization, gives the link in the result instead of asking again", async () => {
            callOutcomes = [() => Promise.reject(reauthorizationRequired), () => Promise.reject(reauthorizationRequired)];
            const client = await connect(modern, { elicitation: { url: {} } });

            const result = await client.callTool({ name: "github.read_issue", arguments: { arguments: {} } });

            expect(prompts).toHaveLength(1);
            expect(result.isError).toBe(true);
            expect(result.content).toEqual([{ type: "text", text: expect.stringContaining(reauthorizationUrl) }]);
        });
    });

    describe("with a client on the 2025 protocol", () => {
        test("runs tools that need no approval", async () => {
            const client = await connect(legacy, { elicitation: { form: {} } });

            const result = await client.callTool({ name: "github.read_issue", arguments: { arguments: {} } });

            expect(result.content).toEqual([{ type: "text", text: "done" }]);
        });

        test("refuses gateway-enforced approval, because the client's capabilities are unknown", async () => {
            const client = await connect(legacy, { elicitation: { form: {} } });

            const result = await client.callTool({ name: "github.write_issue", arguments: { arguments: {} } });

            expect(result).toMatchObject({
                isError: true,
                content: [{ type: "text", text: expect.stringContaining("does not support gateway-enforced approval") }]
            });
            expect(calls).toEqual([]);
        });
    });
});

async function connect(protocol: typeof modern | typeof legacy, capabilities: ClientCapabilities) {
    const client = new Client({ name: "handler-test", version: "1" }, { ...protocol, capabilities });
    if (capabilities.elicitation) {
        client.setRequestHandler("elicitation/create", request => {
            prompts.push(request.params);
            return Promise.resolve(answer(request.params));
        });
    }
    await client.connect(
        new StreamableHTTPClientTransport(new URL("https://gateway.test/mcp"), {
            fetch: (url, init) => sut.handle(new Request(url, init), owner, "client")
        })
    );
    clients.push(client);
    return client;
}
