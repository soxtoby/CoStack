import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

type OAuthOperations = {
    startOAuth: (
        accountId: string,
        principalId: string
    ) => Promise<{ authorizationUrl: string; }>;
    finishOAuth: (
        state: string,
        code: string,
        principalId: string | undefined
    ) => Promise<{ accountId: string; connectionId: string; }>;
    clientMetadataDocument: () => OAuthClientInformationFull;
};

/** The caller supplies the signed-in Principal. The callback completes only for the Principal who started the flow, and the client metadata document is public. */
export async function upstreamOAuthHandler(
    request: Request,
    oauth: OAuthOperations,
    principalId?: string
) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/client-metadata"))
        return Response.json(oauth.clientMetadataDocument());
    if (request.method === "POST" && url.pathname.endsWith("/start")) {
        if (!principalId)
            return Response.json({ error: "Unauthorized" }, { status: 401 });
        const body = (await request.json()) as { accountId?: string; };
        if (!body.accountId)
            return Response.json({ error: "accountId is required" }, { status: 400 });
        return Response.json(await oauth.startOAuth(body.accountId, principalId));
    }
    if (request.method === "GET" && url.pathname.endsWith("/callback")) {
        const providerError = url.searchParams.get("error");
        if (providerError) {
            const description = url.searchParams.get("error_description");
            return Response.json(
                {
                    error: providerError,
                    ...(description ? { error_description: description } : {})
                },
                { status: 400 }
            );
        }
        const state = url.searchParams.get("state");
        const code = url.searchParams.get("code");
        if (!state || !code) {
            return Response.json(
                { error: "Missing OAuth callback parameters" },
                { status: 400 }
            );
        }
        const completed = await oauth.finishOAuth(state, code, principalId);
        const destination = new URL("/connections", url);
        destination.searchParams.set("connection", completed.connectionId);
        destination.searchParams.set("oauth", "connected");
        return Response.redirect(destination, 303);
    }
    return new Response("Not found", { status: 404 });
}
