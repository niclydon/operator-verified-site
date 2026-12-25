// Sign in with World ID on IDKit session proofs.
//
// This is the site's sign-in path that needs no OIDC client
// registration. It runs on the same World RP as the /verify/ check
// (api/_lib/idkit.js) and uses World ID 4 sessions, which World
// documents for returning users:
// https://docs.world.org/world-id/idkit/session-proofs
//
//   First sign-in in a browser: one uniqueness proof of human under
//   the sign-in action, with session_id "create". World returns a
//   session_id bound to that proof.
//   Later sign-ins in that browser: a session proof of the saved
//   session_id, with a fresh RP signature and no action.
//
// Nothing is stored server side. The account key is an HMAC of the
// enrollment nullifier (pairwise to this RP and action, so it is the
// same human on any browser); the World session_id and that key ride
// in a signed, HttpOnly cookie on the visitor's own browser. The
// account key is never returned to the page; the session_id is handed
// to this browser's own page only when it starts a returning sign-in,
// because World App needs it to prove that session. Every proof is bound to the browser
// that started it: the IDKit signal is a random value held in a
// signed, HttpOnly flow cookie, and the result's signal hash must
// match it.
const crypto = require("crypto");
const idkit = require("./idkit");
const {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  signValue,
  verifyValue,
  parseCookies,
  cookieHeader,
  clearCookieHeader,
  randomToken,
} = require("./worldid");

const SIGNIN_ACTION = "operator-verified-signin";
const ACTION_DESCRIPTION = "Sign in to operatorverified.org";
const FLOW_COOKIE = "ov_idkit_flow";
const WORLD_COOKIE = "ov_world";
const FLOW_TTL_SECONDS = 6 * 60;
const WORLD_TTL_SECONDS = 180 * 24 * 60 * 60;
const SESSION_ID_RE = /^session_[0-9a-fA-F]{8,1024}$/;

// Cookie signing key. An explicit SESSION_SECRET wins (it is what the
// OIDC path uses). Otherwise a key is derived from the RP signing key
// with a fixed label, so the cookie key is never the signing key itself
// and the IDKit path needs no extra secret to run.
function sessionKey() {
  const explicit = process.env.SESSION_SECRET || "";
  if (explicit.length >= 32) return explicit;
  const cfg = idkit.config();
  if (!cfg.enabled) return "";
  return crypto
    .createHmac("sha256", Buffer.from(cfg.signingKey, "utf8"))
    .update("operator-verified/session-cookie/v1")
    .digest("hex");
}

function config() {
  const base = idkit.config();
  const key = sessionKey();
  return {
    appId: base.appId,
    rpId: base.rpId,
    signingKey: base.signingKey,
    action: SIGNIN_ACTION,
    sessionKey: key,
    enabled: base.enabled && key.length >= 32,
  };
}

async function signContext(cfg, mode) {
  const { signRequest } = await import("@worldcoin/idkit-core/signing");
  const params = { signingKeyHex: cfg.signingKey, ttl: 300 };
  // Uniqueness proofs sign the action; session proofs omit it.
  if (mode === "create") params.action = cfg.action;
  const sig = signRequest(params);
  return {
    rp_id: cfg.rpId,
    nonce: sig.nonce,
    created_at: sig.createdAt,
    expires_at: sig.expiresAt,
    signature: sig.sig,
  };
}

function signalHash(signal) {
  const { hashSignal } = require("@worldcoin/idkit-core/hashing");
  return hashSignal(signal);
}

function fieldValue(value) {
  if (typeof value !== "string" ||
      !/^(?:0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(value)) return null;
  const n = BigInt(value);
  return n < (1n << 256n) ? n : null;
}

// Shape check before anything is sent to World. mode "create" expects a
// uniqueness proof that also created a session; mode "prove" expects a
// session proof of exactly the session saved for this browser.
function isSigninResult(result, flow) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  if (result.protocol_version !== "4.0") return false;
  if (result.environment != null && result.environment !== "production") return false;
  if (typeof result.session_id !== "string" || !SESSION_ID_RE.test(result.session_id)) return false;
  if (!Array.isArray(result.responses) || result.responses.length !== 1) return false;
  const item = result.responses[0];
  if (!item || typeof item !== "object") return false;
  if (item.identifier !== "proof_of_human" || item.issuer_schema_id !== 1) return false;
  const expected = fieldValue(signalHash(flow.signal));
  if (expected === null || fieldValue(item.signal_hash) !== expected) return false;
  if (flow.mode === "create") {
    if (result.action !== SIGNIN_ACTION) return false;
    return fieldValue(item.nullifier) !== null;
  }
  if (flow.mode === "prove") {
    if (result.action != null) return false;
    if (result.session_id !== flow.sid) return false;
    return Array.isArray(item.session_nullifier) &&
      item.session_nullifier.length >= 1 &&
      fieldValue(String(item.session_nullifier[0])) !== null;
  }
  return false;
}

function isVerifiedSignin(outcome, result, flow) {
  if (!outcome || !outcome.ok || !isSigninResult(result, flow)) return false;
  const body = outcome.body;
  if (!body || typeof body !== "object") return false;
  if (!Array.isArray(body.results) || body.results.length !== 1) return false;
  const verified = body.results[0];
  if (!verified || verified.success !== true) return false;
  if (body.environment != null && body.environment !== "production") return false;
  if (verified.identifier != null && verified.identifier !== "proof_of_human") return false;
  if (flow.mode === "create") {
    if (body.action != null && body.action !== SIGNIN_ACTION) return false;
    const submitted = fieldValue(result.responses[0].nullifier);
    if (verified.nullifier != null && fieldValue(String(verified.nullifier)) !== submitted) return false;
    if (body.nullifier != null && fieldValue(String(body.nullifier)) !== submitted) return false;
  }
  if (body.session_id != null && body.session_id !== result.session_id) return false;
  return true;
}

// Account key: pairwise to this site's RP and the sign-in action already
// (World derives the nullifier from identity, RP and action), and then
// keyed again so the raw nullifier never sits in a cookie.
// Its own key, so setting or rotating SESSION_SECRET never changes it;
// only a new RP signing key would.
function accountKey(cfg, nullifier) {
  const n = fieldValue(nullifier);
  const key = crypto.createHmac("sha256", Buffer.from(cfg.signingKey, "utf8"))
    .update("operator-verified/account-key/v1").digest();
  return crypto.createHmac("sha256", key)
    .update("operator-verified/account/v1:" + n.toString(16))
    .digest("base64url");
}

function readFlow(req, cfg) {
  const flow = verifyValue(parseCookies(req)[FLOW_COOKIE], cfg.sessionKey);
  if (!flow || flow.v !== 1 || flow.typ !== "flow" || (flow.mode !== "create" && flow.mode !== "prove")) return null;
  if (typeof flow.signal !== "string" || flow.signal.length < 16) return null;
  return flow;
}

function readWorld(req, cfg) {
  const w = verifyValue(parseCookies(req)[WORLD_COOKIE], cfg.sessionKey);
  if (!w || w.v !== 1 || w.typ !== "world" || typeof w.sid !== "string" || !SESSION_ID_RE.test(w.sid)) return null;
  if (typeof w.sub !== "string" || !w.sub) return null;
  return w;
}

function newFlow(mode, sid) {
  const now = Math.floor(Date.now() / 1000);
  const flow = { v: 1, typ: "flow", mode, signal: randomToken(24), exp: now + FLOW_TTL_SECONDS };
  if (sid) flow.sid = sid;
  return flow;
}

function sessionCookie(cfg, { sub, mode, presence }) {
  const now = Math.floor(Date.now() / 1000);
  const value = signValue({
    v: 1,
    typ: "session",
    method: "idkit",
    sub,
    acr: "idkit:proof_of_human",
    amr: [mode === "create" ? "idkit-uniqueness" : "idkit-session"],
    presence: presence === true,
    auth_time: now,
    iat: now,
    exp: now + SESSION_TTL_SECONDS,
  }, cfg.sessionKey);
  return cookieHeader(SESSION_COOKIE, value, SESSION_TTL_SECONDS);
}

function worldCookie(cfg, { sid, sub }) {
  const now = Math.floor(Date.now() / 1000);
  const value = signValue({ v: 1, typ: "world", sid, sub, iat: now, exp: now + WORLD_TTL_SECONDS }, cfg.sessionKey);
  return cookieHeader(WORLD_COOKIE, value, WORLD_TTL_SECONDS);
}

// Every signed cookie carries a typ, and a reader accepts only its own,
// so a flow or ov_world value can never stand in for a session.
function isSession(payload) {
  return Boolean(payload) && payload.v === 1 && payload.typ === "session";
}

// Same-origin guard for the POST endpoints, on top of SameSite=Lax.
function sameOrigin(req) {
  const site = req.headers && req.headers["sec-fetch-site"];
  if (site && site !== "same-origin") return false;
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

module.exports = {
  SIGNIN_ACTION,
  ACTION_DESCRIPTION,
  FLOW_COOKIE,
  WORLD_COOKIE,
  FLOW_TTL_SECONDS,
  config,
  sessionKey,
  signContext,
  signalHash,
  isSigninResult,
  isVerifiedSignin,
  accountKey,
  readFlow,
  readWorld,
  newFlow,
  sessionCookie,
  worldCookie,
  sameOrigin,
  isSession,
  signValue,
  clearCookieHeader,
  cookieHeader,
};
