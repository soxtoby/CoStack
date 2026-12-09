import { createFileRoute } from "@tanstack/react-router";
import type { AccessDeniedReason } from "../auth/access-denied";
import { AccessDenied } from "../components/control-app";

export const Route = createFileRoute("/access-denied")({
    validateSearch: (
        search: Record<string, unknown>
    ): { reason: AccessDeniedReason; email: string | undefined; } => ({
        email: typeof search.email === "string" ? search.email : undefined,
        reason: search.reason === "email-unverified" || search.reason === "disabled"
            ? search.reason
            : "not-added"
    }),
    component: AccessDeniedPage
});

function AccessDeniedPage() {
    return <AccessDenied {...Route.useSearch()} />;
}
