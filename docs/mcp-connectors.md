# Adding the MCP server to Claude and ChatGPT

Claude and ChatGPT reach the MCP server as custom connectors. Each has its own app client in the
user pool (`claude` and `chatgpt`): public (no secret), authorization code grant with PKCE, the MCP
server's scope only, and **Google sign-in only**. The pre token generation trigger also refuses the
MCP scope to anyone who didn't sign in through Google. Google sign-in is limited to our Workspace
(see [google-workspace-setup.md](google-workspace-setup.md)), so only Workspace accounts get
tokens for the MCP server.

Cognito's dynamic client registration stays off until the WAF exists, so neither connector
registers itself: you enter the app client's ID when adding the connector. The IDs are in the
deploy run's outputs, `ClaudeClientId` and `ChatGptClientId`. They aren't secrets.

## What the MCP server must do first

Both Claude and ChatGPT read the authorization server's metadata, and both require
`code_challenge_methods_supported` to include `S256`. Cognito's discovery document has omitted
it, although Cognito enforces PKCE. If it still does, the MCP server's protected resource metadata
(RFC 9728) must name an RFC 8414 document of its own, with Cognito's endpoints and `S256` listed.
That belongs to the MCP server, not this repository.

## Claude

Claude.ai, Claude Desktop and the mobile apps all sign in from Anthropic's cloud, and return to
`https://claude.ai/api/mcp/auth_callback`, which the `claude` client allows.

1. Add a custom connector with the MCP server's URL. On Team and Enterprise, an Owner does this
   under Organization settings, Connectors.
2. Under **OAuth client**, choose **Your own OAuth client**, enter `ClaudeClientId`, and leave the
   client secret empty.
3. Connect, and sign in with a Workspace Google account.

Claude Code signs in through a loopback redirect on a random port, which this client doesn't
allow. It would need its own client with a fixed `http://localhost:<port>/callback`.

## ChatGPT

ChatGPT's redirect depends on the authorization server:

- `https://chatgpt.com/connector_platform_oauth_redirect`, the stable one, which the `chatgpt`
  client allows, when the authorization server supports RFC 9207 issuer identification
  (`authorization_response_iss_parameter_supported: true`, and `iss` in every authorization
  response).
- Otherwise `https://chatgpt.com/connector/oauth/<callback ID>`, shown on the connector's
  management page once it's created.

If ChatGPT shows the second kind, add that exact URL to `CHATGPT_CALLBACK_URLS` in
`cdk/lib/app_clients_stack.ts` and deploy before signing in. Then enter `ChatGptClientId` as the
connector's OAuth client ID, with no secret, and sign in with a Workspace Google account.

## If sign-in is refused

A non-Workspace Google account fails at Google. A Twitch user who reaches the MCP clients
another way is refused by the pre token generation trigger, which logs `sign-in denied` in
`/identity-provider/pre-token-generation`.
