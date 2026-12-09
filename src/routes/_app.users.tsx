import { createFileRoute } from "@tanstack/react-router";
import { useControlView, Users } from "../components/control-app";

export const Route = createFileRoute("/_app/users")({ component: Page });

function Page() {
    const view = useControlView();
    return <Users {...view} />;
}
