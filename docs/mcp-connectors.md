# Adding the MCP server to Claude and ChatGPT

Claude and ChatGPT reach the MCP server as custom connectors. Each has its own app client in the
user pool (`claude` and `chatgpt`): public (no secret), authorization code grant with PKCE, the MCP
server's scope (plus `openid`, and `email` for ChatGPT, which asks for it), and **Google sign-in
only**. The pre token generation trigger also refuses the
MCP scope to anyone who didn't sign in through Google. Google sign-in is limited to our Workspace
(see [google-workspace-setup.md](google-workspace-setup.md)), so only Workspace accounts get
tokens for the MCP server.

## The server's URL

Add the connector with exactly `https://mcp.services.kenley.tv`: the root of the domain, with no
path and no trailing slash. It's also the MCP server's resource identifier (`MCP_SERVER_URL` in
`cdk/lambda/mcp_server.ts`, the `McpResource` output), which access tokens carry as their `aud`,
and it must match the `resource` in the server's protected resource metadata character for
character. The scope `https://mcp.services.kenley.tv/mcp` is only Cognito's name for the
permission (the identifier plus `/mcp`), not a URL that serves anything: the server answers only
at its root.

## Client identity

Neither connector registers itself: Cognito's open dynamic client registration stays off until
the WAF exists. Each connector identifies itself one of two ways:

- **Its vendor's client ID metadata document (CIMD), preferred.** The connector sends the URL of
  its published metadata document as its client ID. A CIMD policy on each app client accepts only
  that vendor's URLs (`CLAUDE_CIMD_URL_PATTERNS` and `CHATGPT_CIMD_URL_PATTERNS` in
  `cdk/lib/app_clients_stack.ts`), and Cognito then signs the person in with that app client's
  settings: Google only, the same scopes. It takes the redirect from the document, so nothing
  needs entering.
- **The app client's ID, the fallback.** You enter `ClaudeClientId` or `ChatGptClientId` from the
  deploy run's outputs (they aren't secrets), and the redirect must be one of the app client's
  callback URLs.

Either way the pre token generation trigger refuses the MCP scope to anyone but Google users, so
this doesn't depend on which client ID Cognito sees.

## What to check after the first deploy

Read the user pool's discovery document (`<issuer>/.well-known/openid-configuration`):

- `code_challenge_methods_supported` lists `S256`, which both Claude and ChatGPT require. It did on
  2026-12-11, before this change.
- `client_id_metadata_document_supported` is `true`. Cognito adds it once the pool has a CIMD
  policy.
- `token_endpoint_auth_methods_supported` includes `none`. On 2026-12-11 it listed only
  `client_secret_basic` and `client_secret_post`. Claude uses CIMD only with `none` listed, and
  falls back to dynamic client registration otherwise, which fails here; then use the client ID
  instead.

## Claude

Claude.ai, Claude Desktop and the mobile apps all sign in from Anthropic's cloud.

1. Add a custom connector with the URL `https://mcp.services.kenley.tv`. On Team and Enterprise, an Owner does this
   under Organization settings, Connectors.
2. Under **OAuth client**, choose **Claude's OAuth client (CIMD)**. If that fails, choose **Your
   own OAuth client**, enter `ClaudeClientId`, and leave the client secret empty; Claude then
   returns to `https://claude.ai/api/mcp/auth_callback`, which the `claude` client allows.
3. Connect, and sign in with a Workspace Google account.

Claude Code's metadata document (`https://claude.ai/oauth/claude-code-client-metadata`) matches
the same pattern, and Cognito accepts its loopback redirect on any port, so Claude Code can connect
through CIMD too. The hosted apps' document URL isn't documented; the pattern assumes it's also
under `https://claude.ai/oauth/`. If Cognito refuses it, the URL is in the first authorize request.

## ChatGPT

Add the app with the URL `https://mcp.services.kenley.tv`.

ChatGPT can't sign in through CIMD yet. Its metadata documents state `"token_endpoint_auth_method":
"private_key_jwt"`, and Cognito accepts only public CIMD clients (`none`), so the authorize request
ends at Cognito's error page with `error=invalid_request` and the document's URL as `client_id`.
The CIMD policy for ChatGPT's documents stays, for when either side changes.

Use the `chatgpt` client's ID instead:

1. Create the app in ChatGPT, and copy the redirect shown on its management page,
   `https://chatgpt.com/connector/oauth/<callback ID>` (Cognito lacks RFC 9207 issuer
   identification, so ChatGPT doesn't use its stable redirect).
2. Add that exact URL to `CHATGPT_CALLBACK_URLS` in `cdk/lib/app_clients_stack.ts`, and deploy.
3. In the app's OAuth settings, use a predefined OAuth client: enter `ChatGptClientId`, with no
   secret.
4. Sign in with a Workspace Google account.

A connector that's deleted and created again gets a new callback ID, so its redirect needs adding
again.

## Changing a vendor's documents

Cognito caches each metadata document for at least a day. If a connector's redirect changes, an
admin can refresh it at once with `UpdateClientMetadataUrlState` (`REFRESH`), or remove it with
`INVALIDATE`.

## If sign-in is refused

A non-Workspace Google account fails at Google. A Twitch user who reaches the MCP clients
another way is refused by the pre token generation trigger, which logs `sign-in denied` in
`/identity-provider/pre-token-generation`.
