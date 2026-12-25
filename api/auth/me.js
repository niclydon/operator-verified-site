// GET /api/auth/me — session status for the account page.
// Returns status only: which sign-in paths are enabled, whether a valid
// session exists, and the verified-status claims the page presents.
// The account key (sub) and the World session_id are never returned.
const { SESSION_COOKIE, config, verifyValue, parseCookies } = require("../_lib/worldid");
const signin = require("../_lib/signin");

module.exports = async (req, res) => {
  const oidc = config();
  const idk = signin.config();
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = 200;
  const enabled = oidc.enabled || idk.enabled;
  const base = { enabled, oidc: oidc.enabled, idkit: idk.enabled };
  if (!enabled) {
    res.end(JSON.stringify({ ...base, signed_in: false }));
    return;
  }
  // Both paths sign with the same key whenever SESSION_SECRET is set;
  // without it only the IDKit path can be on, with its derived key.
  const key = idk.enabled ? idk.sessionKey : oidc.sessionSecret;
  const returning = idk.enabled && Boolean(signin.readWorld(req, idk));
  const session = verifyValue(parseCookies(req)[SESSION_COOKIE], key);
  if (!session || session.v !== 1) {
    res.end(JSON.stringify({ ...base, signed_in: false, returning }));
    return;
  }
  res.end(
    JSON.stringify({
      ...base,
      signed_in: true,
      returning,
      method: session.method === "idkit" ? "idkit" : "oidc",
      acr: session.acr,
      amr: session.amr,
      presence: session.presence === true,
      auth_time: session.auth_time,
      session_iat: session.iat,
    })
  );
};
