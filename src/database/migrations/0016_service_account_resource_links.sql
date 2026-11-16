-- Service Account clients were created without a link to the protected MCP
-- resource, so the token endpoint rejected them with invalid_target.
INSERT INTO "oauthClientResource"(id, "clientId", "resourceId", "createdAt")
SELECT gen_random_uuid()::text, s.oauth_client_id, r.identifier, now()
FROM service_accounts s
CROSS JOIN "oauthResource" r
WHERE s.oauth_client_id IS NOT NULL
ON CONFLICT ("clientId", "resourceId") DO NOTHING;
