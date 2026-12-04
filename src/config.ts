/**
 * Where the CLI talks to. Production is compiled in; every value can be
 * overridden from the environment (staging, a local stack). No internal or
 * staging host is written in this public package.
 */

export interface Config {
  /** The portal origin that serves /api/* (sign-in data, workspaces, keys). */
  apiUrl: string;
  /** The gateway origin that serves /v1/* (inference, the public catalogue). */
  gatewayUrl: string;
  /** The relay that carries `stav agent` views; only its origin. */
  relayUrl: string;
  auth0Domain: string;
  auth0ClientId: string;
  auth0Audience: string;
}

/**
 * The Auth0 native application "Stav CLI" (tenant stav-eu, no secret,
 * PKCE, 127.0.0.1 callbacks). A client id is public by design.
 */
export const PROD_AUTH0_CLIENT_ID = 'AFfwAgHuE4yxYJzDW24lxzwfnV746UY6';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const trim = (v: string | undefined, fallback: string) => (v && v.trim() ? v.trim().replace(/\/+$/, '') : fallback);
  return {
    apiUrl: trim(env.STAV_API_URL, 'https://stav.ai'),
    gatewayUrl: trim(env.STAV_GATEWAY_URL, 'https://api.stav.ai'),
    relayUrl: trim(env.STAV_RELAY_URL, 'wss://relay.stav.ai'),
    auth0Domain: trim(env.STAV_AUTH0_DOMAIN, 'auth.stav.ai'),
    auth0ClientId: trim(env.STAV_AUTH0_CLIENT_ID, PROD_AUTH0_CLIENT_ID),
    auth0Audience: trim(env.STAV_AUTH0_AUDIENCE, 'https://api.stav.ai') + '/',
  };
}
