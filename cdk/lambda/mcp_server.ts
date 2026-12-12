/**
 * @fileoverview The MCP server's resource identifier and scope, shared by the
 * CDK and the sign-in triggers so that the two can't disagree.
 */

/**
 * The MCP server's URL: its resource identifier, and the `aud` of the access
 * tokens issued for it. Changing it invalidates every token issued for it.
 */
export const MCP_SERVER_URL = 'https://mcp.services.kenley.tv';

/** The MCP server's one scope, for now: everything the server offers. */
export const MCP_SCOPE_NAME = 'mcp';

/** The full scope an MCP client asks for: `<MCP server URL>/mcp`. */
export const MCP_SCOPE = `${MCP_SERVER_URL}/${MCP_SCOPE_NAME}`;
