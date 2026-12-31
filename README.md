# identity-provider

Identity for our APIs and MCP servers, built on Amazon Cognito.

Cognito runs users, sign-in (managed login, federated to Google and Twitch), and issues access
tokens bound to the API they're for. Each token names the upstream provider and the user's ID
there (`idp_iss`, `idp_sub`). This repository configures Cognito in CDK and
provides the parts an API uses to trust those tokens:

- **CDK** (`cdk/`): the user pool, its app clients and each API's resource server and scopes.
- **Verifier** (`java/verifier/`): a Java library that checks an access token's signature,
  issuer, audience and scopes. It trusts issuers by exact `iss` match against an allowlist, so
  another issuer can be added later without changing the APIs that use it.

The first customer is a Java MCP server. It serves its own protected resource metadata (RFC 9728)
naming Cognito as its authorization server, and checks each request's bearer token with the
verifier.

The second is the Helios console (kench/helios-console), a single-page app: the public app client
`helios-console` signs in with the authorization code grant and PKCE, and asks for the Helios
Control API's scopes (`https://helios-control.services.kenley.tv/read` and `/write`); the API
checks that audience and those scopes.

The third is Workbench (kench/workbench-android), an Android app: the public app client
`workbench-android` signs in the same way through AppAuth, with the redirect
`tv.kenley.workbench:/oauth2redirect`, and asks for the read and write scopes (it starts and stops
streams). Its refresh tokens last 30 days and rotate on every refresh.

The MCP server's clients are Claude and ChatGPT, as custom connectors: the public app clients
`claude` and `chatgpt` sign in with the authorization code grant and PKCE, and ask for the MCP
server's scope (`https://mcp.services.kenley.tv/mcp`, a scope name, not a path). The MCP server's
URL is `https://mcp.services.kenley.tv`, with no path or trailing slash. Each also accepts its vendor's client ID
metadata documents (CIMD), so the connector needn't be given a client ID. They offer only Google
sign-in, and the pre
token generation trigger refuses that scope to anyone but Google users, so only accounts in our
Workspace reach the MCP server. Adding the connectors is in
[docs/mcp-connectors.md](docs/mcp-connectors.md).

Sign-in is through Google, limited to our Google Workspace, or Twitch, limited to an allowlist and
teams. The one-time setup for each is in
[docs/google-workspace-setup.md](docs/google-workspace-setup.md) and
[docs/twitch-setup.md](docs/twitch-setup.md).

Teams are groups of people, by rule or by hand, that Helios devices grant access to. Tokens for
the Helios Control API carry a scope per team the person is on. Managing them is in
[docs/teams.md](docs/teams.md).

## Build

```sh
cd cdk && npm ci && npm run build && npm run lint && npm test && npx cdk synth
cd java && ./gradlew check
```

Needs Node.js 26 and JDK 25.

## License

[CC0 1.0](LICENSE).
