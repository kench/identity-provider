/**
 * @fileoverview The user pool's app clients: the applications people sign in
 * to. Every client signs in through Google or Twitch and gets no password flows,
 * and has a managed login style: without one, the newer managed login shows
 * "Login pages unavailable" for that client.
 *
 * Until the WAF exists, Cognito's open dynamic client registration stays off,
 * so each client is registered here. The MCP clients (Claude and ChatGPT) also
 * accept their vendor's client ID metadata documents (CIMD), from a fixed list
 * of URL patterns, so the person needn't enter a client ID.
 */

import {CfnResource, Duration, NestedStack} from 'aws-cdk-lib';
import type {NestedStackProps} from 'aws-cdk-lib';
import {
  CfnManagedLoginBranding,
  CfnUserPoolClient,
  OAuthScope,
  UserPoolClient,
  UserPoolClientIdentityProvider,
} from 'aws-cdk-lib/aws-cognito';
import type {
  UserPool,
  UserPoolIdentityProviderGoogle,
  UserPoolIdentityProviderOidc,
  UserPoolResourceServer,
} from 'aws-cdk-lib/aws-cognito';
import type {Construct} from 'constructs';

import {MCP_SCOPE} from '../lambda/mcp_server';
import {TWITCH} from '../lambda/sign_in_providers';

/**
 * Where the sign-in test client's authorization code goes. Nothing needs to
 * listen there: the code in the browser's address bar shows sign-in worked.
 */
export const SIGN_IN_TEST_CALLBACK_URL = 'http://localhost:8080/callback';

/**
 * Where the Helios console is served (kench/helios-console, hosted by
 * kench/helios-cloud), and where its development server runs. Until the
 * custom domain exists, the first is CloudFront's default domain.
 */
export const HELIOS_CONSOLE_ORIGINS = [
  'https://dnhrhf7ycdrhi.cloudfront.net',
  'http://localhost:5173',
];

/** The console's page that receives the authorization code. */
export const HELIOS_CONSOLE_CALLBACK_PATH = '/auth/callback';

/**
 * Where Workbench (kench/workbench-android) receives the authorization code and
 * returns after sign-out: private-use URI schemes based on its application ID
 * (RFC 8252, section 7.1). AppAuth catches them in the app.
 */
export const WORKBENCH_ANDROID_CALLBACK_URL =
  'tv.kenley.workbench:/oauth2redirect';
export const WORKBENCH_ANDROID_LOGOUT_URL = 'tv.kenley.workbench:/signedout';

/**
 * Where Claude (claude.ai, Claude Desktop and the mobile apps, which all sign
 * in from Anthropic's cloud) receives the authorization code.
 */
export const CLAUDE_CALLBACK_URL = 'https://claude.ai/api/mcp/auth_callback';

/**
 * Where ChatGPT receives the authorization code when it signs in with the
 * `chatgpt` client's ID. Its stable redirect is used only when the
 * authorization server supports RFC 9207 issuer identification, which Cognito
 * doesn't; otherwise each connector has its own,
 * `https://chatgpt.com/connector/oauth/<callback ID>`, shown on the
 * connector's management page once it's created. Each connector's goes here.
 */
export const CHATGPT_CALLBACK_URLS = [
  'https://chatgpt.com/connector_platform_oauth_redirect',
  // The Workspace's ChatGPT connector, created 2026-12-12.
  'https://chatgpt.com/connector/oauth/RRebkmnWMIMl',
];

/**
 * Claude's client ID metadata documents, all under `https://claude.ai/oauth/`:
 * Claude Code's is `claude-code-client-metadata`; the hosted apps' isn't
 * documented. A pattern holds at most one `*`.
 */
export const CLAUDE_CIMD_URL_PATTERNS = ['https://claude.ai/oauth/*'];

/**
 * ChatGPT's client ID metadata documents: the stable one, and the per-connector
 * one it uses when the authorization server lacks RFC 9207 issuer
 * identification, as Cognito does. Each lists the redirect it uses, which
 * Cognito takes from the document rather than the app client.
 *
 * Cognito refuses them for now (`invalid_request`): their
 * `token_endpoint_auth_method` is `private_key_jwt`, and Cognito accepts only
 * public CIMD clients (`none`). Kept so that ChatGPT's CIMD works as soon as
 * either changes; until then ChatGPT signs in with the `chatgpt` client's ID.
 */
export const CHATGPT_CIMD_URL_PATTERNS = [
  'https://chatgpt.com/oauth/client.json',
  'https://chatgpt.com/oauth/*/client.json',
];

/**
 * The CloudFormation type of a CIMD policy, which maps metadata URL patterns
 * to one app client. aws-cdk-lib has no construct for it yet.
 */
export const CIMD_POLICY_TYPE = 'AWS::Cognito::CIMDPolicy';

/** What the app clients stack needs from the user pool stack. */
export interface AppClientsStackProps extends NestedStackProps {
  /** The user pool the clients belong to. */
  readonly userPool: UserPool;
  /** Google sign-in, which must exist before a client can name it. */
  readonly google: UserPoolIdentityProviderGoogle;
  /** Twitch sign-in, likewise. */
  readonly twitch: UserPoolIdentityProviderOidc;
  /** The Helios Control API, which must exist before a client names its scopes. */
  readonly heliosControl: UserPoolResourceServer;
  /** The Helios Control API's scopes. */
  readonly heliosControlScopes: OAuthScope[];
  /** The MCP server, which must exist before a client names its scope. */
  readonly mcpServer: UserPoolResourceServer;
}

/** The nested stack for the user pool's app clients. */
export class AppClientsStack extends NestedStack {
  /**
   * A public client for trying Google sign-in end to end: authorization code
   * grant, no secret, and only the OpenID Connect scopes. Cognito doesn't
   * require PKCE, so it's up to the caller to send it.
   */
  readonly signInTest: UserPoolClient;

  /**
   * The Helios console, a single-page app: a public client (no secret) using
   * the authorization code grant with PKCE, for the Helios Control API's
   * scopes. Twitch gives no email or profile, so it asks for neither.
   */
  readonly heliosConsole: UserPoolClient;

  /**
   * Workbench, an Android app: a public client (no secret) using the
   * authorization code grant with PKCE, for the Helios Control API's read scope
   * only. Its refresh tokens last 30 days, since a phone shouldn't ask for
   * sign-in daily, and rotate on every refresh, so a stolen one stops working
   * at the owner's next refresh.
   */
  readonly workbenchAndroid: UserPoolClient;

  /** Claude's MCP connector (see {@link mcpClient}). */
  readonly claude: UserPoolClient;

  /** ChatGPT's MCP connector (see {@link mcpClient}). */
  readonly chatGpt: UserPoolClient;

  constructor(scope: Construct, id: string, props: AppClientsStackProps) {
    super(scope, id, {
      description: "Identity provider: the user pool's app clients",
      ...props,
    });

    this.signInTest = new UserPoolClient(this, 'SignInTest', {
      userPool: props.userPool,
      userPoolClientName: 'sign-in-test',
      generateSecret: false,
      supportedIdentityProviders: [
        UserPoolClientIdentityProvider.GOOGLE,
        UserPoolClientIdentityProvider.custom(TWITCH.name),
      ],
      oAuth: {
        flows: {authorizationCodeGrant: true},
        scopes: [OAuthScope.OPENID, OAuthScope.EMAIL, OAuthScope.PROFILE],
        callbackUrls: [SIGN_IN_TEST_CALLBACK_URL],
      },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(1),
    });
    // Only refreshing tokens: no password, SRP or custom sign-in through the
    // Cognito API. Left unset, Cognito would allow SRP and custom auth.
    const cfnClient = this.signInTest.node.defaultChild as CfnUserPoolClient;
    cfnClient.explicitAuthFlows = ['ALLOW_REFRESH_TOKEN_AUTH'];
    // A client naming a provider fails to create until the provider exists.
    this.signInTest.node.addDependency(props.google, props.twitch);
    this.addManagedLoginStyle(props.userPool, this.signInTest);

    this.heliosConsole = new UserPoolClient(this, 'HeliosConsole', {
      userPool: props.userPool,
      userPoolClientName: 'helios-console',
      generateSecret: false,
      supportedIdentityProviders: [
        UserPoolClientIdentityProvider.GOOGLE,
        UserPoolClientIdentityProvider.custom(TWITCH.name),
      ],
      oAuth: {
        flows: {authorizationCodeGrant: true},
        scopes: [OAuthScope.OPENID, ...props.heliosControlScopes],
        callbackUrls: HELIOS_CONSOLE_ORIGINS.map(
          origin => `${origin}${HELIOS_CONSOLE_CALLBACK_PATH}`,
        ),
        logoutUrls: HELIOS_CONSOLE_ORIGINS.map(origin => `${origin}/`),
      },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(1),
    });
    const cfnConsole = this.heliosConsole.node
      .defaultChild as CfnUserPoolClient;
    cfnConsole.explicitAuthFlows = ['ALLOW_REFRESH_TOKEN_AUTH'];
    this.heliosConsole.node.addDependency(
      props.google,
      props.twitch,
      props.heliosControl,
    );
    this.addManagedLoginStyle(props.userPool, this.heliosConsole);

    this.workbenchAndroid = new UserPoolClient(this, 'WorkbenchAndroid', {
      userPool: props.userPool,
      userPoolClientName: 'workbench-android',
      generateSecret: false,
      supportedIdentityProviders: [
        UserPoolClientIdentityProvider.GOOGLE,
        UserPoolClientIdentityProvider.custom(TWITCH.name),
      ],
      oAuth: {
        flows: {authorizationCodeGrant: true},
        // Read and write: Workbench starts and stops devices' streams.
        scopes: [OAuthScope.OPENID, ...props.heliosControlScopes],
        callbackUrls: [WORKBENCH_ANDROID_CALLBACK_URL],
        logoutUrls: [WORKBENCH_ANDROID_LOGOUT_URL],
      },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      // A retried refresh within 10 seconds may still use the old token.
      refreshTokenRotationGracePeriod: Duration.seconds(10),
    });
    // No sign-in through the Cognito API at all. Cognito refuses
    // ALLOW_REFRESH_TOKEN_AUTH on a client with refresh token rotation: the app
    // refreshes at the token endpoint instead. Left unset, Cognito would allow
    // SRP and custom auth.
    const cfnWorkbench = this.workbenchAndroid.node
      .defaultChild as CfnUserPoolClient;
    cfnWorkbench.explicitAuthFlows = [];
    this.workbenchAndroid.node.addDependency(
      props.google,
      props.twitch,
      props.heliosControl,
    );
    this.addManagedLoginStyle(props.userPool, this.workbenchAndroid);

    this.claude = this.mcpClient(
      props,
      'Claude',
      'claude',
      [CLAUDE_CALLBACK_URL],
      CLAUDE_CIMD_URL_PATTERNS,
    );
    // ChatGPT asks for `openid email` besides the MCP scope, and Cognito
    // refuses the whole request (`invalid_scope`) if any scope isn't allowed.
    this.chatGpt = this.mcpClient(
      props,
      'ChatGpt',
      'chatgpt',
      CHATGPT_CALLBACK_URLS,
      CHATGPT_CIMD_URL_PATTERNS,
      [OAuthScope.EMAIL],
    );
  }

  /**
   * An MCP connector's client: public (no secret), the authorization code grant
   * with PKCE, for the MCP server's scope only. Only Google sign-in, so only
   * accounts in our Workspace; the pre token generation trigger refuses the MCP
   * scope to anyone else as well. Refresh tokens last 30 days, so the connector
   * doesn't ask for sign-in daily, and rotate on every refresh.
   *
   * The connector either sends the client's ID (entered by the person, with
   * `callbackUrls` as its redirects) or the URL of its vendor's client ID
   * metadata document, matching one of `cimdUrlPatterns`: Cognito then uses
   * this client's settings with the document's redirects.
   *
   * `extraScopes` are OpenID Connect scopes the connector asks for besides
   * `openid` and the MCP scope. They don't widen what its tokens can reach:
   * the MCP server checks for the MCP scope.
   */
  private mcpClient(
    props: AppClientsStackProps,
    id: string,
    name: string,
    callbackUrls: string[],
    cimdUrlPatterns: string[],
    extraScopes: OAuthScope[] = [],
  ): UserPoolClient {
    const client = new UserPoolClient(this, id, {
      userPool: props.userPool,
      userPoolClientName: name,
      generateSecret: false,
      supportedIdentityProviders: [UserPoolClientIdentityProvider.GOOGLE],
      oAuth: {
        flows: {authorizationCodeGrant: true},
        // A plain string from the constant identifier, so this stack doesn't
        // take a reference to the resource servers' (it depends on it instead).
        scopes: [
          OAuthScope.OPENID,
          ...extraScopes,
          OAuthScope.custom(MCP_SCOPE),
        ],
        callbackUrls,
      },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      refreshTokenRotationGracePeriod: Duration.seconds(10),
    });
    // No sign-in through the Cognito API: with refresh token rotation, Cognito
    // refuses ALLOW_REFRESH_TOKEN_AUTH, and refreshes go to the token endpoint.
    const cfnClient = client.node.defaultChild as CfnUserPoolClient;
    cfnClient.explicitAuthFlows = [];
    client.node.addDependency(props.google, props.mcpServer);
    this.addManagedLoginStyle(props.userPool, client);
    new CfnResource(client, 'CimdPolicy', {
      type: CIMD_POLICY_TYPE,
      properties: {
        UserPoolId: props.userPool.userPoolId,
        ClientId: client.userPoolClientId,
        PolicyName: name,
        URLPatterns: cimdUrlPatterns,
      },
    });
    return client;
  }

  /** Gives a client's managed login pages Cognito's default look. */
  private addManagedLoginStyle(userPool: UserPool, client: UserPoolClient) {
    new CfnManagedLoginBranding(client, 'ManagedLoginStyle', {
      userPoolId: userPool.userPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: true,
    });
  }
}
