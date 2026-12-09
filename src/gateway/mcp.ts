import { requireMcpAuth } from "@better-auth/mcp";
import type { JWTPayload } from "jose";
import { auth } from "../auth/auth";
import { ConnectionManager } from "../connections/manager";
import { SecretVault } from "../connections/secrets";
import { databasePool } from "../database/pool";
import { GatewayHandler } from "./handler";
import { GatewayService } from "./service";

const applicationUrl = new URL(
    process.env.APPLICATION_URL ?? "http://localhost:3000"
);
let gatewayPromise: Promise<{ service: GatewayService; handler: GatewayHandler; }> | undefined;

async function gateway() {
    gatewayPromise ??= SecretVault.fromBase64(requiredSecretKey()).then(
        vault => {
            const service = new GatewayService(
                databasePool(),
                new ConnectionManager(databasePool(), vault),
                applicationUrl
            );
            return { service, handler: new GatewayHandler(service) };
        }
    );
    return gatewayPromise;
}

export async function closeGateway() {
    if (!gatewayPromise)
        return;
    const { service, handler } = await gatewayPromise;
    await handler.close();
    await service.close();
    gatewayPromise = undefined;
}

function requiredSecretKey() {
    const key = process.env.ACCOUNT_SECRET_KEY;
    if (!key)
        throw new Error("ACCOUNT_SECRET_KEY is required");
    return key;
}

export function validateGatewayRequest(request: Request) {
    const url = new URL(request.url);
    if (url.host !== applicationUrl.host)
        return new Response("Invalid Host", { status: 400 });
    const origin = request.headers.get("origin");
    if (origin && origin !== applicationUrl.origin)
        return new Response("Invalid Origin", { status: 403 });
    if (request.method !== "POST") {
        return new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "POST" }
        });
    }
}

const protectedMcpHandler = requireMcpAuth(
    auth,
    async (request, claims) => {
        const { service, handler } = await gateway();
        const principal = claims.sub
            ? await service.loadPrincipal(claims.sub, tokenClientId(claims))
            : undefined;
        if (!principal)
            return jsonRpcError(403, "Principal is disabled or unknown");
        return handler.handle(request, principal, tokenClientId(claims));
    },
    {
        resource: applicationUrl.href.replace(/\/$/, "") + "/mcp",
        requiredScopes: ["mcp:use"]
    }
);

export function mcpHandler(request: Request) {
    const invalid = validateGatewayRequest(request);
    return invalid ?? protectedMcpHandler(request);
}

function tokenClientId(claims: JWTPayload) {
    const value = claims.client_id ?? claims.azp;
    return typeof value === "string" ? value : undefined;
}

function jsonRpcError(status: number, message: string) {
    return Response.json(
        { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
        { status }
    );
}
