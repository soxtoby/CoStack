import { describe, expect, test } from "bun:test";
import { connectionReadiness } from "./readiness";

describe("connectionReadiness", () => {
    test("with a usable Account and discovered tools is ready", () => {
        expect(connectionReadiness(facts())).toBe("ready");
    });

    test("without anyone's Accounts but with discovered tools is ready, because the gateway calls it anonymously", () => {
        expect(connectionReadiness(facts({ hasAccounts: false, usableAccountCount: 0 }))).toBe("ready");
    });

    test("without anyone's Accounts or discovered tools needs sign-in", () => {
        expect(connectionReadiness(facts({ hasAccounts: false, usableAccountCount: 0, hasTools: false }))).toBe("sign_in");
    });

    test("with only other Users' Accounts needs sign-in", () => {
        expect(connectionReadiness(facts({ usableAccountCount: 0 }))).toBe("sign_in");
    });

    test("with only rejected Accounts the User may re-authorize needs re-authorization", () => {
        expect(connectionReadiness(facts({ usableAccountCount: 0, reauthorizableAccountCount: 1 }))).toBe("reauthorize");
    });

    test("with a usable Account and a rejected one is ready", () => {
        expect(connectionReadiness(facts({ reauthorizableAccountCount: 1 }))).toBe("ready");
    });

    test("with a usable Account but no discovered tools has no tools", () => {
        expect(connectionReadiness(facts({ hasTools: false }))).toBe("no_tools");
    });

    test("without Group access has no access, even with a usable Account", () => {
        expect(connectionReadiness(facts({ groupAccess: false }))).toBe("no_access");
    });

    test("when disabled is disabled, whatever else holds", () => {
        expect(connectionReadiness(facts({ enabled: false, groupAccess: false, usableAccountCount: 0 }))).toBe("disabled");
    });
});

function facts(overrides: Partial<Parameters<typeof connectionReadiness>[0]> = {}) {
    return {
        enabled: true,
        groupAccess: true,
        hasAccounts: true,
        usableAccountCount: 1,
        reauthorizableAccountCount: 0,
        hasTools: true,
        ...overrides
    };
}
