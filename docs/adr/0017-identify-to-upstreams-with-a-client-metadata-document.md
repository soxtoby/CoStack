---
status: accepted
owner: Simon Oxtoby
type: security risk assessment
---

# Identify CoStack to upstream authorization servers with a client metadata document

CoStack publishes a Client ID Metadata Document at a fixed, public HTTPS URL under its application URL and uses that URL as its OAuth client ID with upstream authorization servers that support it. A Connection's configured OAuth application still takes precedence, and Dynamic Client Registration remains the fallback, following the MCP authorization order. Anyone can fetch the document without signing in.

The document holds only CoStack's name, its OAuth callback URL and the grants it uses: no secrets and no User data. Upstream authorization servers, which already receive CoStack's authorization requests, fetch it. Tokens obtained this way are stored like any other Account's, encrypted per Account.

## Considered Options

- Require a configured OAuth application where registration is unavailable: needs a client secret, which servers accepting only metadata documents never issue.
- Prefer Dynamic Client Registration where both are offered: leaves a registration per Account at each upstream, and MCP ranks it below metadata documents.
- Authenticate with a private key in the document: adds a signing key to protect and rotate, while PKCE already binds each code to CoStack's own flow.

## Controls

- The document lists only CoStack's own callback URL: an authorization server delivering codes for CoStack's client ID anywhere else.
- The callback completes an authorization only for the signed-in User who started it, and discards it on any other attempt: someone who opens another User's authorization link granting that User's Account their upstream access.

## Accepted risks

- Anyone can name CoStack's client ID in an authorization request, so an upstream consent screen may show CoStack for a request CoStack did not start: codes still reach only CoStack's callback, which completes only flows the signed-in User started.
- A refresh token taken from CoStack works without a client secret: tokens are encrypted per Account, and a secret would sit in the same vault.
- Changing the application URL changes CoStack's client ID, so upstreams treat it as a new client and Accounts must be re-authorized: the URL is fixed per deployment.
