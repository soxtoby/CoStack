import { createFileRoute } from "@tanstack/react-router";
import { Connections, useControlView } from "../components/control-app";

export const Route = createFileRoute("/_app/connections")({
    component: Page,
    validateSearch: (
        search: Record<string, unknown>
    ): {
        connection?: string;
        oauth?: "connected";
        reauthorize?: string;
        signIn?: true;
    } => ({
        ...(typeof search.connection === "string"
            ? { connection: search.connection }
            : {}),
        ...(search.oauth === "connected" ? { oauth: "connected" as const } : {}),
        ...(typeof search.reauthorize === "string"
            ? { reauthorize: search.reauthorize }
            : {}),
        ...(search.signIn === true ? { signIn: true as const } : {})
    })
});

function Page() {
    const view = useControlView();
    return <Connections {...view} />;
}
