import { describe, expect, test } from "bun:test";
import type { Capability, PrincipalAuthorization } from "../auth/authorization";
import { controlActionAccess, mayPerformControlAction } from "./control-authorization";

function principal(
    capabilities: Array<Capability> = [],
    administrator = false
): PrincipalAuthorization {
    return {
        id: "principal-1",
        disabled: false,
        administrator,
        capabilities: new Set(capabilities)
    };
}

describe("/api/control action authorization", () => {
    test("restricts registry and OAuth configuration to connection managers", () => {
        for (
            const action of [
                "browse-registry",
                "import-registry",
                "set-tool-policies",
                "configure-upstream-oauth"
            ]
        ) {
            expect(mayPerformControlAction(principal(), action)).toBe(false);
            expect(
                mayPerformControlAction(principal(["manage_accounts"]), action)
            ).toBe(false);
            expect(
                mayPerformControlAction(principal(["manage_connections"]), action)
            ).toBe(true);
        }
    });
    test("reserves audit retention changes for Administrators", () => {
        expect(controlActionAccess("set-audit-retention")).toBe("administrator");
        expect(
            mayPerformControlAction(principal(["view_audit"]), "set-audit-retention")
        ).toBe(false);
        expect(
            mayPerformControlAction(principal([], true), "set-audit-retention")
        ).toBe(true);
    });

    test("keeps connection and account capabilities separate", () => {
        const connectionManager = principal(["manage_connections"]);
        const accountManager = principal(["manage_accounts"]);

        expect(
            mayPerformControlAction(connectionManager, "create-connection")
        ).toBe(true);
        expect(
            mayPerformControlAction(connectionManager, "create-shared-account")
        ).toBe(false);
        expect(
            mayPerformControlAction(accountManager, "create-shared-account")
        ).toBe(true);
        expect(mayPerformControlAction(accountManager, "create-connection")).toBe(
            false
        );
    });

    test("reserves connection deletion for connection managers", () => {
        expect(controlActionAccess("delete-connection")).toBe("manage_connections");
        expect(mayPerformControlAction(principal(), "delete-connection")).toBe(
            false
        );
        expect(
            mayPerformControlAction(
                principal(["manage_accounts"]),
                "delete-connection"
            )
        ).toBe(false);
        expect(
            mayPerformControlAction(
                principal(["manage_connections"]),
                "delete-connection"
            )
        ).toBe(true);
    });

    test("rejects every action for a disabled Principal", () => {
        const disabled = {
            ...principal(["manage_connections", "manage_accounts"], true),
            disabled: true
        };
        expect(mayPerformControlAction(disabled, "create-connection")).toBe(false);
        expect(mayPerformControlAction(disabled, "set-approval-method")).toBe(false);
    });

    test("leaves self-service actions outside administrative capabilities", () => {
        expect(controlActionAccess("set-approval-method")).toBeUndefined();
        expect(controlActionAccess("create-personal-account")).toBeUndefined();
    });
});
