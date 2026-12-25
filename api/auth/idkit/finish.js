// POST /api/auth/idkit/finish — complete a Sign in with World ID attempt.
// Body: { result } where result is the complete IDKit result from the
// browser. The result must match the attempt this browser started (mode,
// signal and, for a returning sign-in, the saved session); it is then
// forwarded unchanged to World's verify endpoint, and only World's
// confirmation creates a session on this site. Portal detail is never
// reflected to the browser.
const { readJsonBody, verifyWithWorld, sendJson } = require("../../_lib/idkit");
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
  const flow = signin.readFlow(req, cfg);
  // One attempt, one result: the flow cookie is spent whatever happens.
  const clearFlow = signin.clearCookieHeader(signin.FLOW_COOKIE);
  if (!flow) {
    res.setHeader("Set-Cookie", clearFlow);
    sendJson(res, 400, { signed_in: false, error: "no_attempt" });
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    res.setHeader("Set-Cookie", clearFlow);
    sendJson(res, 400, { signed_in: false, error: "bad_json" });
    return;
  }
  const result = body ? body.result : null;
  if (!signin.isSigninResult(result, flow)) {
    res.setHeader("Set-Cookie", clearFlow);
    sendJson(res, 200, { signed_in: false, error: "proof_mismatch" });
    return;
  }
  let outcome;
  try {
    outcome = await verifyWithWorld(result);
  } catch {
    res.setHeader("Set-Cookie", clearFlow);
    sendJson(res, 200, { signed_in: false, error: "verify_unreachable" });
    return;
  }
  if (!signin.isVerifiedSignin(outcome, result, flow)) {
    res.setHeader("Set-Cookie", clearFlow);
    sendJson(res, 200, { signed_in: false, error: "portal_rejected", mode: flow.mode });
    return;
  }
  // Only World's own answer counts; the browser's JSON could say anything.
  const presence = outcome.body?.user_presence_completed === true;
  const cookies = [clearFlow];
  if (flow.mode === "create") {
    const sub = signin.accountKey(cfg, result.responses[0].nullifier);
    cookies.push(signin.sessionCookie(cfg, { sub, mode: "create", presence }));
    cookies.push(signin.worldCookie(cfg, { sid: result.session_id, sub }));
  } else {
    const world = signin.readWorld(req, cfg);
    if (!world || world.sid !== flow.sid) {
      res.setHeader("Set-Cookie", clearFlow);
      sendJson(res, 200, { signed_in: false, error: "session_changed" });
      return;
    }
    cookies.push(signin.sessionCookie(cfg, { sub: world.sub, mode: "prove", presence }));
  }
  res.setHeader("Set-Cookie", cookies);
  sendJson(res, 200, { signed_in: true, mode: flow.mode });
};
