// GET /api/auth/logout — clears this site's session cookie.
// This ends the session on this site only; it does not sign the
// visitor out of World ID itself. ?forget=1 also drops the World
// session this browser saved for returning sign-ins, so the next
// sign-in here starts over with a fresh proof of human.
const { SESSION_COOKIE, clearCookieHeader } = require("../_lib/worldid");
const { WORLD_COOKIE } = require("../_lib/signin");

module.exports = async (req, res) => {
  const forget = /(?:^|[?&])forget=1(?:&|$)/.test(String(req.url || "").split("?")[1] || "");
  const cookies = [clearCookieHeader(SESSION_COOKIE)];
  if (forget) cookies.push(clearCookieHeader(WORLD_COOKIE));
  res.statusCode = 302;
  res.setHeader("Set-Cookie", cookies);
  res.setHeader("Location", "/account/");
  res.end();
};
