import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/** Renders markup for components that use router links. */
export async function render(node: ReactNode) {
    const router = createRouter({
        routeTree: createRootRoute({ component: () => node }),
        history: createMemoryHistory()
    });
    await router.load();
    return renderToStaticMarkup(<RouterProvider router={router} />);
}
