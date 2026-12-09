---
status: accepted
owner: Simon Oxtoby
type: security risk assessment
---

# Carry gateway-enforced approvals through the client's retry

CoStack serves the 2026-07-28 MCP protocol, answering each request on its own, so any replica can answer any request (ADR-0009). For gateway-enforced approval, it answers a tool call with an approval form, and the client retries the call with the user's answer and a reference to the pending approval. Re-authorization links reach the user the same way. Clients on the 2025 protocol still connect, but declare their capabilities only once per connection, so they cannot use gateway-enforced approval.

The reference names a stored approval and its random nonce, and passes through the client between the two requests. No new data is stored. Claude and ChatGPT are the expected clients, and both are moving to 2026-07-28.

## Considered Options

- Hold MCP sessions in memory: keeps in-call approval for 2025 clients, but ties CoStack to one replica and drops sessions on restart.
- Sign the reference: the approval is already stored and bound to the call, so a signing key adds a secret without adding a check.

## Controls

- The retry runs the tool only with a stored, unexpired, unused approval for the same Principal, Connection, Account, tool and arguments, which it consumes: a client forging or reusing an approval, or attaching it to a different call.
- A declined approval ends the call, even if the tool's policy or the user's approval method changed meanwhile: a refused call running anyway.
- Approval-required tools fail closed unless the request declares form elicitation: a call running without the user being asked.

## Accepted risks

- A misbehaving client can answer the approval form without asking the user: gateway-enforced approval has always relied on the client showing it, and the answer still approves only the exact call.
- Users with gateway-enforced approval cannot run approval-required tools from 2025-protocol clients: the expected clients are moving to 2026-07-28, and those users can choose client-managed approval.
- The client sees the approval nonce and may log it: it approves one call once, within five minutes.
