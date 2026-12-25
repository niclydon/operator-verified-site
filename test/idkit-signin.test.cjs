const test = require("node:test");
const assert = require("node:assert/strict");

process.env.WORLD_SITE_SIGNING_KEY = "1".repeat(64);
delete process.env.SESSION_SECRET;

const signin = require("../api/_lib/signin");
const start = require("../api/auth/idkit/start");
const finish = require("../api/auth/idkit/finish");
const me = require("../api/auth/me");
const logout = require("../api/auth/logout");

const SID = "session_" + "ab".repeat(32);
const NULLIFIER = "0x" + "c".repeat(64);

function response() {
  return {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body) { this.raw = body; try { this.body = JSON.parse(body); } catch { this.body = body; } },
  };
}

function request({ method = "POST", body, cookies = {}, headers = {}, url = "/" } = {}) {
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
  return {
    method,
    url,
    body,
    headers: { host: "operatorverified.org", cookie, ...headers },
  };
}

function setCookies(res) {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = {};
  for (const c of list) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    out[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
  }
  return out;
}

function createResult(signal, overrides = {}) {
  return {
    protocol_version: "4.0",
    nonce: "0x01",
    action: signin.SIGNIN_ACTION,
    session_id: SID,
    environment: "production",
    responses: [{
      identifier: "proof_of_human",
      issuer_schema_id: 1,
      nullifier: NULLIFIER,
      signal_hash: signin.signalHash(signal),
      proof: ["1", "2", "3", "4", "5"],
      expires_at_min: 1,
    }],
    ...overrides,
  };
}

function proveResult(signal, overrides = {}) {
  return {
    protocol_version: "4.0",
    nonce: "0x02",
    session_id: SID,
    environment: "production",
    responses: [{
      identifier: "proof_of_human",
      issuer_schema_id: 1,
      session_nullifier: ["123", "456"],
      signal_hash: signin.signalHash(signal),
      proof: ["1", "2", "3", "4", "5"],
      expires_at_min: 1,
    }],
    ...overrides,
  };
}

const worldOk = { success: true, environment: "production", results: [{ identifier: "proof_of_human", success: true }] };

function mockWorld(body, ok = true) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok, status: ok ? 200 : 400, json: async () => body };
  };
  return calls;
}

test("cookie key is derived from the signing key, never equal to it", () => {
  const key = signin.sessionKey();
  assert.equal(key.length, 64);
  assert.notEqual(key, process.env.WORLD_SITE_SIGNING_KEY);
  assert.equal(signin.config().enabled, true);
});

test("a create result must match the action, a session, the flow signal and one proof of human", () => {
  const flow = signin.newFlow("create");
  assert.equal(signin.isSigninResult(createResult(flow.signal), flow), true);
  const refused = [
    createResult("another-signal-value-xx"),
    createResult(flow.signal, { action: "operator-verified-check" }),
    createResult(flow.signal, { session_id: undefined }),
    createResult(flow.signal, { session_id: "session_zz" }),
    createResult(flow.signal, { environment: "staging" }),
    createResult(flow.signal, { protocol_version: "3.0" }),
  ];
  for (const r of refused) assert.equal(signin.isSigninResult(r, flow), false);
  const selfie = createResult(flow.signal);
  selfie.responses[0] = { ...selfie.responses[0], identifier: "selfie", issuer_schema_id: 11 };
  assert.equal(signin.isSigninResult(selfie, flow), false);
  const two = createResult(flow.signal);
  two.responses.push(two.responses[0]);
  assert.equal(signin.isSigninResult(two, flow), false);
});

test("a prove result must be a session proof of exactly the saved session", () => {
  const flow = signin.newFlow("prove", SID);
  assert.equal(signin.isSigninResult(proveResult(flow.signal), flow), true);
  assert.equal(signin.isSigninResult(proveResult(flow.signal, { session_id: "session_" + "cd".repeat(32) }), flow), false);
  assert.equal(signin.isSigninResult(proveResult(flow.signal, { action: signin.SIGNIN_ACTION }), flow), false);
  const noNullifier = proveResult(flow.signal);
  noNullifier.responses[0].session_nullifier = [];
  assert.equal(signin.isSigninResult(noNullifier, flow), false);
});

test("World must confirm one successful proof of human", () => {
  const flow = signin.newFlow("create");
  const r = createResult(flow.signal);
  assert.equal(signin.isVerifiedSignin({ ok: true, body: worldOk }, r, flow), true);
  assert.equal(signin.isVerifiedSignin({ ok: false, body: worldOk }, r, flow), false);
  assert.equal(signin.isVerifiedSignin({ ok: true, body: { ...worldOk, results: [] } }, r, flow), false);
  assert.equal(signin.isVerifiedSignin({ ok: true, body: { ...worldOk, results: [{ success: false }] } }, r, flow), false);
  assert.equal(signin.isVerifiedSignin({ ok: true, body: { ...worldOk, action: "other" } }, r, flow), false);
  assert.equal(signin.isVerifiedSignin({ ok: true, body: { ...worldOk, results: [{ success: true, nullifier: "0x1" }] } }, r, flow), false);
  assert.equal(signin.isVerifiedSignin({ ok: true, body: { ...worldOk, session_id: "session_" + "ef".repeat(32) } }, r, flow), false);
});

test("start refuses cross-site and wrong methods", async () => {
  let res = response();
  await start(request({ headers: { "sec-fetch-site": "cross-site" } }), res);
  assert.equal(res.statusCode, 403);
  res = response();
  await start(request({ headers: { origin: "https://evil.example" } }), res);
  assert.equal(res.statusCode, 403);
  res = response();
  await start(request({ method: "GET" }), res);
  assert.equal(res.statusCode, 405);
});

test("first sign-in: create, verify with World, session and saved World session", async () => {
  let res = response();
  await start(request({ body: {} }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mode, "create");
  assert.equal(res.body.action, signin.SIGNIN_ACTION);
  assert.equal(res.body.session_id, undefined);
  assert.equal(typeof res.body.rp_context.signature, "string");
  const flowCookie = setCookies(res)[signin.FLOW_COOKIE];
  assert.ok(flowCookie);

  const calls = mockWorld(worldOk);
  const result = createResult(res.body.signal);
  res = response();
  await finish(request({ body: { result }, cookies: { [signin.FLOW_COOKIE]: flowCookie } }), res);
  assert.deepEqual(res.body, { signed_in: true, mode: "create" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, result);
  const set = setCookies(res);
  assert.equal(set[signin.FLOW_COOKIE], "");
  assert.ok(set.ov_session);
  assert.ok(set[signin.WORLD_COOKIE]);
  assert.ok(!res.raw.includes(NULLIFIER) && !res.raw.includes(SID));

  res = response();
  await me(request({ method: "GET", cookies: { ov_session: set.ov_session, [signin.WORLD_COOKIE]: set[signin.WORLD_COOKIE] } }), res);
  assert.equal(res.body.signed_in, true);
  assert.equal(res.body.method, "idkit");
  assert.equal(res.body.acr, "idkit:proof_of_human");
  assert.deepEqual(res.body.amr, ["idkit-uniqueness"]);
  assert.equal(res.body.returning, true);
  assert.equal(res.body.sub, undefined);
  assert.ok(!res.raw.includes(SID));
});

test("returning sign-in proves the saved session and keeps the same account key", async () => {
  const world = signin.signValue({ v: 1, typ: "world", sid: SID, sub: "acct-1", iat: 1, exp: 4102444800 }, signin.sessionKey());
  let res = response();
  await start(request({ body: {}, cookies: { [signin.WORLD_COOKIE]: world } }), res);
  assert.equal(res.body.mode, "prove");
  assert.equal(res.body.session_id, SID);
  assert.equal(res.body.action, undefined);
  const flowCookie = setCookies(res)[signin.FLOW_COOKIE];

  mockWorld(worldOk);
  const result = proveResult(res.body.signal);
  res = response();
  await finish(request({ body: { result }, cookies: { [signin.FLOW_COOKIE]: flowCookie, [signin.WORLD_COOKIE]: world } }), res);
  assert.deepEqual(res.body, { signed_in: true, mode: "prove" });
  const set = setCookies(res);
  assert.equal(set[signin.WORLD_COOKIE], undefined);
  const session = require("../api/_lib/worldid").verifyValue(set.ov_session, signin.sessionKey());
  assert.equal(session.sub, "acct-1");
  assert.deepEqual(session.amr, ["idkit-session"]);

  res = response();
  await start(request({ body: { fresh: true }, cookies: { [signin.WORLD_COOKIE]: world } }), res);
  assert.equal(res.body.mode, "create");
});

test("finish refuses a result from another attempt, World rejections and a missing attempt", async () => {
  let res = response();
  await start(request({ body: {} }), res);
  const flowCookie = setCookies(res)[signin.FLOW_COOKIE];
  const signal = res.body.signal;

  const calls = mockWorld(worldOk);
  res = response();
  await finish(request({ body: { result: createResult("not-this-browsers-signal") }, cookies: { [signin.FLOW_COOKIE]: flowCookie } }), res);
  assert.equal(res.body.error, "proof_mismatch");
  assert.equal(calls.length, 0);

  mockWorld({ success: false, code: "max_verifications_reached", detail: "secret detail" }, false);
  res = response();
  await finish(request({ body: { result: createResult(signal) }, cookies: { [signin.FLOW_COOKIE]: flowCookie } }), res);
  assert.equal(res.body.signed_in, false);
  assert.equal(res.body.error, "portal_rejected");
  assert.ok(!res.raw.includes("secret detail"));
  assert.equal(setCookies(res).ov_session, undefined);

  res = response();
  await finish(request({ body: { result: createResult(signal) } }), res);
  assert.equal(res.body.error, "no_attempt");

  const forged = signin.signValue({ v: 1, typ: "flow", mode: "create", signal, exp: 4102444800 }, "x".repeat(64));
  res = response();
  await finish(request({ body: { result: createResult(signal) }, cookies: { [signin.FLOW_COOKIE]: forged } }), res);
  assert.equal(res.body.error, "no_attempt");
});

test("sign out clears the session, and forget also clears the saved World session", async () => {
  let res = response();
  await logout(request({ method: "GET", url: "/api/auth/logout" }), res);
  let set = setCookies(res);
  assert.equal(set.ov_session, "");
  assert.equal(set[signin.WORLD_COOKIE], undefined);
  res = response();
  await logout(request({ method: "GET", url: "/api/auth/logout?forget=1" }), res);
  set = setCookies(res);
  assert.equal(set[signin.WORLD_COOKIE], undefined, "forget is POST only");
  res = response();
  await logout(request({ method: "POST", url: "/api/auth/logout?forget=1", headers: { "sec-fetch-site": "cross-site" } }), res);
  assert.equal(setCookies(res)[signin.WORLD_COOKIE], undefined, "forget refuses cross-site");
  res = response();
  await logout(request({ method: "POST", url: "/api/auth/logout?forget=1", headers: { "sec-fetch-site": "same-origin" } }), res);
  set = setCookies(res);
  assert.equal(set.ov_session, "");
  assert.equal(set[signin.WORLD_COOKIE], "");
});

test("a flow or saved World session cookie never counts as a session", async () => {
  let res = response();
  await start(request({ body: {} }), res);
  const flowCookie = setCookies(res)[signin.FLOW_COOKIE];
  const world = signin.signValue({ v: 1, typ: "world", sid: SID, sub: "acct-1", iat: 1, exp: 4102444800 }, signin.sessionKey());
  for (const fake of [flowCookie, world]) {
    res = response();
    await me(request({ method: "GET", cookies: { ov_session: fake } }), res);
    assert.equal(res.body.signed_in, false);
  }
  const session = signin.signValue({ v: 1, typ: "session", method: "idkit", sub: "x", exp: 4102444800 }, signin.sessionKey());
  res = response();
  await start(request({ body: {}, cookies: { [signin.WORLD_COOKIE]: session } }), res);
  assert.equal(res.body.mode, "create", "a session cookie is not a saved World session");
  res = response();
  await finish(request({ body: { result: createResult("whatever-signal-123456") }, cookies: { [signin.FLOW_COOKIE]: world } }), res);
  assert.equal(res.body.error, "no_attempt");
});

test("the presence claim comes from World, not from the browser", async () => {
  let res = response();
  await start(request({ body: {} }), res);
  const flowCookie = setCookies(res)[signin.FLOW_COOKIE];
  mockWorld(worldOk);
  const result = { ...createResult(res.body.signal), user_presence_completed: true };
  res = response();
  await finish(request({ body: { result }, cookies: { [signin.FLOW_COOKIE]: flowCookie } }), res);
  const s1 = require("../api/_lib/worldid").verifyValue(setCookies(res).ov_session, signin.sessionKey());
  assert.equal(s1.presence, false);

  res = response();
  await start(request({ body: {} }), res);
  const flow2 = setCookies(res)[signin.FLOW_COOKIE];
  const signal2 = res.body.signal;
  mockWorld({ ...worldOk, user_presence_completed: true });
  res = response();
  await finish(request({ body: { result: createResult(signal2) }, cookies: { [signin.FLOW_COOKIE]: flow2 } }), res);
  const s2 = require("../api/_lib/worldid").verifyValue(setCookies(res).ov_session, signin.sessionKey());
  assert.equal(s2.presence, true);
});

test("the account key does not depend on SESSION_SECRET", () => {
  const before = signin.accountKey(signin.config(), NULLIFIER);
  process.env.SESSION_SECRET = "s".repeat(40);
  const after = signin.accountKey(signin.config(), NULLIFIER);
  delete process.env.SESSION_SECRET;
  assert.equal(before, after);
});
