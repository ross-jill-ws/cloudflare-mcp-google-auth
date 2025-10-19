import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { fetchUpstreamAuthToken, getUpstreamAuthorizeUrl, Props } from "./utils";
import { clientIdAlreadyApproved, parseRedirectApproval, renderApprovalDialog } from "./workers-oauth-utils";

const app = new Hono<{ Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } }>();



// Test endpoint to verify Google OAuth credentials
app.get("/test-config", async (c) => {
  try {
    const clientId = await c.env.OAUTH_KV.get('GOOGLE_CLIENT_ID');
    const clientSecret = await c.env.OAUTH_KV.get('GOOGLE_CLIENT_SECRET');
    const cookieKey = await c.env.OAUTH_KV.get('COOKIE_ENCRYPTION_KEY');

    return c.json({
      success: true,
      hasClientId: !!clientId,
      hasClientSecret: !!clientSecret,
      hasCookieKey: !!cookieKey,
      clientIdLength: clientId?.length || 0,
      clientSecretLength: clientSecret?.length || 0,
      cookieKeyLength: cookieKey?.length || 0,
    });
  } catch (error) {
    return c.json({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }, 500);
  }
});

app.get("/authorize", async (c) => {
  const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  const { clientId } = oauthReqInfo;
  if (!clientId) {
    return c.text("Invalid request", 400);
  }

  const cookieKey = await c.env.OAUTH_KV.get('COOKIE_ENCRYPTION_KEY');
  if (!cookieKey) {
    return c.text("COOKIE_ENCRYPTION_KEY not configured in KV", 500);
  }

  if (await clientIdAlreadyApproved(c.req.raw, oauthReqInfo.clientId, cookieKey)) {
    const googleClientId = await c.env.OAUTH_KV.get('GOOGLE_CLIENT_ID');
    if (!googleClientId) {
      return c.text("GOOGLE_CLIENT_ID not configured in KV", 500);
    }
    return redirectToGoogle(c.req.raw, oauthReqInfo, googleClientId);
  }

  return renderApprovalDialog(c.req.raw, {
    client: await c.env.OAUTH_PROVIDER.lookupClient(clientId),
    server: {
      name: "Google OAuth Demo",
      logo: "https://lh3.googleusercontent.com/COxitqgJr1sJnIDe8-jiKhxDx1FrYbtRHKJ9z_hELisAlapwE9LUPh6fcXIfb5vwpbMl4xl9H9TRFPc5NOO8Sb3VSgIBrfRYvW6cUA",
      description: "This MCP Server is a demo for Google OAuth.",
    },
    state: { oauthReqInfo },
  });
});

app.post("/authorize", async (c) => {
  const cookieKey = await c.env.OAUTH_KV.get('COOKIE_ENCRYPTION_KEY');
  if (!cookieKey) {
    return c.text("COOKIE_ENCRYPTION_KEY not configured in KV", 500);
  }

  const { state, headers } = await parseRedirectApproval(c.req.raw, cookieKey);
  if (!state.oauthReqInfo) {
    return c.text("Invalid request", 400);
  }

  const googleClientId = await c.env.OAUTH_KV.get('GOOGLE_CLIENT_ID');
  if (!googleClientId) {
    return c.text("GOOGLE_CLIENT_ID not configured in KV", 500);
  }
  return redirectToGoogle(c.req.raw, state.oauthReqInfo, googleClientId, headers);
});

async function redirectToGoogle(request: Request, oauthReqInfo: AuthRequest, googleClientId: string, headers: Record<string, string> = {}) {
  if (!googleClientId) {
    throw new Error('GOOGLE_CLIENT_ID not configured');
  }

  return new Response(null, {
    status: 302,
    headers: {
      ...headers,
      location: getUpstreamAuthorizeUrl({
        upstreamUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        scope: "openid email profile",
        clientId: googleClientId,
        redirectUri: new URL("/callback", request.url).href,
        state: btoa(JSON.stringify(oauthReqInfo)),
      }),
    },
  });
}

/**
 * OAuth Callback Endpoint
 *
 * This route handles the callback from Google after user authentication.
 * It exchanges the temporary code for an access token, then stores some
 * user metadata & the auth token as part of the 'props' on the token passed
 * down to the client. It ends by redirecting the client back to _its_ callback URL
 */
app.get("/callback", async (c) => {
  const oauthReqInfo = JSON.parse(atob(c.req.query("state") as string)) as AuthRequest;
  if (!oauthReqInfo.clientId) {
    return c.text("Invalid state", 400);
  }

  const googleClientId = await c.env.OAUTH_KV.get('GOOGLE_CLIENT_ID');
  const googleClientSecret = await c.env.OAUTH_KV.get('GOOGLE_CLIENT_SECRET');

  if (!googleClientId || !googleClientSecret) {
    return c.text("Google OAuth credentials not configured in KV", 500);
  }

  const [accessToken, errResponse] = await fetchUpstreamAuthToken({
    upstreamUrl: "https://oauth2.googleapis.com/token",
    clientId: googleClientId,
    clientSecret: googleClientSecret,
    code: c.req.query("code"),
    redirectUri: new URL("/callback", c.req.url).href,
    grantType: "authorization_code",
  });
  if (errResponse) return errResponse;

  const userResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });
  const userData = await userResponse.json() as { id: string; name: string; email: string; picture?: string };
  const { id: login, name, email, picture } = userData;

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: oauthReqInfo,
    userId: login,
    metadata: {
      label: name,
    },
    scope: oauthReqInfo.scope,
    props: {
      login,
      name,
      email,
      accessToken,
      provider: 'google',
      picture,
    } as Props,
  });

  return Response.redirect(redirectTo);
});

export { app as GoogleHandler };
