import { createMcpHandler } from "@modelcontextprotocol/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { logger } from "../server/logging";
import { createGatewayServer } from "./server";
import type { GatewayService } from "./service";
import type { GatewayPrincipal } from "./types";

// Bun closes a connection after 10 quiet seconds by default, which would cut off a streamed response still waiting on an upstream call.
const keepAliveMs = 5000;

type GatewayAuthInfo = AuthInfo & { extra: { principal: GatewayPrincipal; }; };

/** Serves each MCP request on its own, so no request depends on state held from an earlier one. */
export class GatewayHandler {
    private readonly handler;

    constructor(service: GatewayService) {
        this.handler = createMcpHandler(
            context => {
                const { clientId, extra } = context.authInfo as GatewayAuthInfo;
                return createGatewayServer(service, extra.principal, clientId || undefined);
            },
            {
                // Streamed from the start, so keep-alives flow while a call waits on the upstream server.
                responseMode: "sse",
                keepAliveMs,
                onerror: error => logger.error(error, "MCP request failed")
            }
        );
    }

    handle(request: Request, principal: GatewayPrincipal, clientId?: string) {
        // CoStack has already verified the token; the handler passes this through to the server factory untouched.
        const authInfo: GatewayAuthInfo = { token: "", clientId: clientId ?? "", scopes: [], extra: { principal } };
        return this.handler.fetch(request, { authInfo });
    }

    close() {
        return this.handler.close();
    }
}
