# AGENTS.md

The identity provider for our APIs and MCP servers. Amazon Cognito holds users, sign-in and
tokens; this repository configures Cognito in CDK and ships what an API needs to trust its
tokens. The first customer is a Java MCP server; `README.md` covers the design.

## Layout

```
cdk/    CDK app (TypeScript): the IdentityProvider stack, lambda/ for the sign-in triggers and the
        Twitch team sync, scripts/ for managing teams.
        cdk/AGENTS.md has the CDK instructions
java/   Gradle project (Java 25): verifier/, the iss-keyed access token verifier library
docs/   by-hand setup: Google Workspace and Twitch sign-in, teams, the MCP connectors, the deploy role
```

## Check your work

```sh
cd cdk && npm ci && npm run build && npm run lint && npm test && npx cdk synth
cd java && ./gradlew check
```

CI runs these on every PR, with at least 90% line coverage in both.

## Deploying

Only through `.github/workflows/deploy.yml`, started by hand from `main`
(`gh workflow run deploy.yml --ref main`), and only when the owner asks. Never run `cdk deploy`
locally. The workflow runs in the `production` environment and assumes `identity-provider-deploy`,
which trusts only that environment's OIDC subject (`docs/deploy-role.md`). The repository and its
Actions logs are public: keep the AWS account ID out of both.

## Rules

- Conventional Commits for commits and PR titles (checked in CI); squash merges; branch first,
  never commit to `main`.
- Scaffold new projects with their CLI (`cdk init`, `gradle init`, `smithy init`), never by hand.
- Tokens are trusted by exact `iss` match against an allowlist; never fetch discovery or keys
  for an unlisted issuer. A user is `(iss, sub)`, never `sub` alone.
- IAM grants stay least-privilege and are asserted exactly in the tests.
- Never log or print tokens, client secrets or keys, or pass them as command-line arguments.
- Sign-in is through Google (limited to our Workspace) or Twitch (limited to the allowlist table
  or a team, checked by the pre token generation trigger): no local users or passwords, self
  sign-up off. Providers are
  listed once, in `cdk/lambda/sign_in_providers.ts`. Their credentials live in the Secrets
  Manager secrets `identity-provider/google-oauth` and `identity-provider/twitch-oauth`; the CDK
  refers to them by name only. The allowlist's entries stay out of the repository.
- The MCP server is for Workspace accounts only: its clients offer only Google, and the pre token
  generation trigger refuses its scope (`GOOGLE_ONLY_SCOPES` in `cdk/lambda/sign_in_policy.ts`)
  to every other provider's users.
- Tokens carry the upstream identity as `idp_iss` and `idp_sub`, added by the pre token
  generation trigger. The triggers run on every sign-in: a bug in them locks everyone out.
- Teams (`docs/teams.md`) live in the `identity-provider-teams` table, changed only with
  `cdk/scripts/teams.ts`. A team's ID is a UUIDv7 and never changes; only its friendly name does.
  Team scopes are `https://helios-control.services.kenley.tv/team/<team ID>`; read and write
  levels are set on devices in helios-cloud, never here. Twitch facts older than 8 hours don't
  count, and failures leave people off teams, never on them. The inbound federation trigger never
  fails a sign-in and never stores Twitch's token. Team IDs, explicit members, canary users and
  the Twitch channels that rules name (names or IDs) stay out of the repository, its
  pull requests and anything else public; examples use placeholder IDs.
- TypeScript: Google style (gts), named exports, `snake_case` files, TypeScript 6.0 until
  typescript-eslint supports 7. Java: Google Java Style, Dagger for dependency injection,
  JUnit, JaCoCo and Mockito.
- DynamoDB tables: `TableClass.STANDARD`, on-demand billing, retained.

## Temporary simplifications

Don't reverse these silently; each ends with its own change:

- No WAF. Until it exists, Cognito's open dynamic client registration stays off and MCP clients
  are pre-registered in CDK. Client ID metadata documents (CIMD) are accepted only from the
  vendors' URL patterns in `cdk/lib/app_clients_stack.ts`, each mapped to its pre-registered client.
- No custom domain. It comes later under `services.kenley.tv` as a separate deploy, since that
  deploy waits on DNS records added by hand.

## Out of scope

Token exchange, our own token issuer, an identity map and a management API wait until a second
issuer or customer needs them. Existing systems keep their own authentication.
