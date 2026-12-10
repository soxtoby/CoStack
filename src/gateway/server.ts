import { CLIENT_CAPABILITIES_META_KEY, inputRequired, inputResponse, Server } from "@modelcontextprotocol/server";
import type { CallToolRequest, CallToolResult, ClientCapabilities, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
// The v2 validator rejects draft-07 tuple items and draft-04 schemas, which upstream servers still publish.
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { directTools, selectAccount } from "./direct-tools";
import { GatewayError } from "./service";
import type { GatewayService } from "./service";
import type { GatewayPrincipal, GatewayTool } from "./types";

const approvalInput = "approval";
const reauthorizationInput = "reauthorization";

/** Serves one MCP request. Access, Accounts, policies and the principal's preferences may change between requests. */
export function createGatewayServer(
    service: GatewayService,
    principal: GatewayPrincipal,
    clientId?: string
) {
    const server = new Server(
        { name: "costack", version: "0.1.0" },
        {
            capabilities: { tools: {} },
            instructions:
                "Connected service operations are directly callable, with one definition per connection operation. Pass upstream parameters in arguments and select account by namespace when multiple accounts are listed. Respect availability and approval requirements. "
                + "When a call fails because an account needs re-authorization, give the user the CoStack link from the result. "
                + (principal.kind === "service_account"
                    ? "Service Accounts cannot invoke approval-required tools."
                    : principal.approvalMethod === "client_managed"
                    ? "For approval-required tools, obtain user approval for the exact account and arguments before calling."
                    : "The gateway requests approval when required.")
        }
    );
    server.setRequestHandler("tools/list", async () => {
        await service.refreshStaleTools(principal);
        return { tools: directTools(await service.accessibleTools(principal)).map(tool => tool.definition) };
    });
    server.setRequestHandler("tools/call", async (request, ctx) => {
        try {
            return await callTool(service, principal, request.params, ctx, clientId);
        } catch (error) {
            // Asked only on a call's first round, so a retry that still fails falls back to the link in the message.
            if (
                error instanceof GatewayError
                && error.link
                && elicitationModes(ctx).url
                && !isRetry(ctx)
            ) {
                return inputRequired({
                    inputRequests: {
                        [reauthorizationInput]: inputRequired.elicitUrl({ message: error.link.message, url: error.link.url.href })
                    },
                    // Marks the retry even if the client sends no answer with it.
                    requestState: reauthorizationInput
                });
            }
            return {
                isError: true,
                content: [
                    {
                        type: "text",
                        text: error instanceof Error ? error.message : String(error)
                    }
                ]
            };
        }
    });
    return server;
}

async function callTool(
    service: GatewayService,
    principal: GatewayPrincipal,
    params: CallToolRequest["params"],
    ctx: ServerContext,
    clientId: string | undefined
): Promise<CallToolResult | InputRequiredResult> {
    const tool = directTools(await service.accessibleTools(principal)).find(
        candidate => candidate.definition.name === params.name
    );
    if (!tool) {
        throw new GatewayError(
            "Tool is unavailable or not authorized",
            "tool_not_found"
        );
    }
    const input = params.arguments ?? {};
    const selected = selectAccount(tool, input.account);
    if (
        Object.keys(input).some(
            key => key !== "account" && key !== "arguments"
        )
        || !input.arguments
        || typeof input.arguments !== "object"
        || Array.isArray(input.arguments)
    ) {
        throw new GatewayError(
            "Pass upstream parameters as an arguments object",
            "invalid_arguments"
        );
    }
    const args = input.arguments as Record<string, unknown>;
    const validation = new AjvJsonSchemaValidator().getValidator(
        selected.inputSchema
    )(args);
    if (!validation.valid)
        throw new GatewayError(validation.errorMessage, "invalid_arguments");
    // The policy or the user's approval method may have changed since they were asked, so a refusal stands either way.
    const answer = inputResponse(ctx.mcpReq.inputResponses, approvalInput);
    if (answer.kind !== "missing" && !(answer.kind === "elicit" && answer.action === "accept" && answer.content?.approve === true))
        throw new GatewayError("User declined approval", "approval_declined");
    if (
        selected.policy === "require_approval"
        && principal.approvalMethod !== "client_managed"
    ) {
        return gatewayApprovedCall(service, principal, selected, args, clientId, ctx, answer.kind !== "missing");
    }
    return resultOf(
        await service.call(
            principal,
            selected,
            args,
            selected.policy === "require_approval"
                && principal.approvalMethod === "client_managed"
                ? "approved"
                : "ordinary",
            clientId,
            ctx.mcpReq.signal
        )
    );
}

/**
 * Asks the user to approve the call, then runs it when the client retries with their answer.
 * The client echoes the approval back between the two requests, so it is checked against the stored approval before the call runs.
 */
async function gatewayApprovedCall(
    service: GatewayService,
    principal: GatewayPrincipal,
    tool: GatewayTool,
    args: Record<string, unknown>,
    clientId: string | undefined,
    ctx: ServerContext,
    approved: boolean
) {
    if (principal.kind !== "user") {
        throw new GatewayError(
            "Service Accounts cannot use approval-required tools",
            "approval_unavailable"
        );
    }
    if (!elicitationModes(ctx).form) {
        throw new GatewayError(
            "This client does not support gateway-enforced approval. To use approval-required tools from it, set your approval method to client managed in CoStack.",
            "approval_unsupported"
        );
    }
    const [id, nonce] = ctx.mcpReq.requestState<string>()?.split(".") ?? [];
    if (!approved || !id || !nonce) {
        const approval = await service.createApproval(principal, tool, args);
        return inputRequired({
            inputRequests: {
                [approvalInput]: inputRequired.elicit({
                    message: `Approve ${tool.toolName} on ${tool.connectionName}${
                        tool.accountId ? ` using ${tool.accountName} (${tool.accountKind}, ${tool.accountNamespace})` : ""
                    }? The gateway never stores tool arguments.`,
                    requestedSchema: {
                        type: "object",
                        properties: {
                            approve: {
                                type: "boolean",
                                title: "Approve this call",
                                default: false
                            }
                        },
                        required: ["approve"]
                    }
                })
            },
            requestState: `${approval.id}.${approval.nonce}`
        });
    }
    await service.consumeApproval(principal, id, nonce, tool, args);
    return resultOf(
        await service.call(principal, tool, args, "approved", clientId, ctx.mcpReq.signal)
    );
}

function isRetry(ctx: ServerContext) {
    return Object.keys(ctx.mcpReq.inputResponses ?? {}).length > 0 || ctx.mcpReq.requestState() !== undefined;
}

/** Only clients on the 2026-07-28 protocol send their capabilities, and they send them with every request. */
function elicitationModes(ctx: ServerContext) {
    // The SDK types the envelope without its keys.
    const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities; } | undefined;
    const elicitation = envelope?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation;
    return {
        // Declaring elicitation without naming a mode means form mode.
        form: elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined),
        url: elicitation?.url !== undefined
    };
}

function resultOf(value: unknown): CallToolResult {
    if (
        value
        && typeof value === "object"
        && Array.isArray((value as CallToolResult).content)
    ) {
        // CoStack proxies only tools (ADR-0004), so an upstream request for user input is not passed on.
        const { content, structuredContent, isError, _meta } = value as CallToolResult;
        return {
            content,
            ...structuredContent !== undefined && { structuredContent },
            ...isError !== undefined && { isError },
            ..._meta !== undefined && { _meta }
        };
    }
    return { content: [{ type: "text", text: JSON.stringify(value) }] };
}
