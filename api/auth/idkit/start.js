// POST /api/auth/idkit/start — begin a Sign in with World ID attempt
// on IDKit. Body: { fresh?: true }. Returns what the page needs to build
// the IDKit request and sets a signed, HttpOnly flow cookie that binds
// the attempt to this browser.
//
// A browser that has signed in before carries a signed ov_world cookie
// with its World session; it gets a session proof ("prove"). Any other
// browser, or fresh: true, gets a uniqueness proof that creates a
// session ("create").
const { readJsonBody, sendJson } = require("../../_lib/idkit");
const signin = require("../../_lib/signin");

module.exports = async (req, res) => {
  const cfg = signin.config();
  if (!cfg.enabled) {
    sendJson(res, 503, { enabled: false });
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }
  if (!signin.sameOrigin(req)) {
    sendJson(res, 403, { error: "cross_origin" });
    return;
  }
  let body = {};
  try {
    body = (await readJsonBody(req)) || {};
  } catch {
    sendJson(res, 400, { error: "bad_json" });
    return;
  }
  const world = body.fresh === true ? null : signin.readWorld(req, cfg);
  const mode = world ? "prove" : "create";
  let rp_context;
  try {
    rp_context = await signin.signContext(cfg, mode);
  } catch {
    sendJson(res, 500, { error: "signing_failed" });
    return;
  }
  const flow = signin.newFlow(mode, world ? world.sid : null);
  res.setHeader("Set-Cookie",
    signin.cookieHeader(signin.FLOW_COOKIE, signin.signValue(flow, cfg.sessionKey), signin.FLOW_TTL_SECONDS));
  const out = {
    mode,
    app_id: cfg.appId,
    rp_context,
    signal: flow.signal,
    action_description: signin.ACTION_DESCRIPTION,
  };
  if (mode === "create") out.action = cfg.action;
  else out.session_id = world.sid;
  sendJson(res, 200, out);
};
