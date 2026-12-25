// Browser client for the /account/ page's Sign in with World ID.
// Bundled with esbuild into assets/signin-client.js:
//   npx esbuild client-src/signin-client.js --bundle --platform=browser \
//     --format=iife --minify --outfile=assets/signin-client.js
// Exposes window.OVSignin.start({ fresh }). The account page loads this
// bundle on demand, only after /api/auth/me says IDKit sign-in is on and
// the visitor presses the button.
//
// The flow: ask the site to start an attempt (it picks a first-time
// uniqueness proof or a returning session proof and binds the attempt
// to this browser), build the IDKit request, show the connector URI as
// a QR code and a link, poll for World App, then send the complete
// result to the site, which verifies it with World before it creates a
// session. Raw results live in page memory only.
import { IDKit, CredentialRequest } from "@worldcoin/idkit-core";
import QRCode from "qrcode";

function el(id) {
  return document.getElementById(id);
}

function setStatus(text) {
  const node = el("ovs-log");
  if (node) node.textContent = text || "";
}

async function api(path, body) {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `http_${response.status}`);
  return data;
}

async function buildRequest(ctx) {
  const credential = CredentialRequest("proof_of_human", { signal: ctx.signal });
  if (ctx.mode === "prove") {
    return IDKit.proveSession(ctx.session_id, {
      app_id: ctx.app_id,
      rp_context: ctx.rp_context,
      action_description: ctx.action_description,
      environment: "production",
    }).constraints(credential);
  }
  return IDKit.request({
    app_id: ctx.app_id,
    action: ctx.action,
    session_id: "create",
    rp_context: ctx.rp_context,
    allow_legacy_proofs: false,
    action_description: ctx.action_description,
    environment: "production",
  }).constraints(credential);
}

async function start(options) {
  const fresh = Boolean(options && options.fresh);
  const qrWrap = el("ovs-qr-wrap");
  const buttons = document.querySelectorAll("[data-ovs-start]");
  buttons.forEach((b) => { b.disabled = true; });
  let stage = "preparing";
  try {
    setStatus("Preparing the sign-in…");
    const ctx = await api("/api/auth/idkit/start", fresh ? { fresh: true } : {});
    const request = await buildRequest(ctx);

    const qrImg = el("ovs-qr");
    if (qrImg) {
      qrImg.src = await QRCode.toDataURL(request.connectorURI, { width: 264, margin: 1 });
    }
    const openLink = el("ovs-open");
    if (openLink) openLink.href = request.connectorURI;
    if (qrWrap) qrWrap.hidden = false;
    stage = "waiting";
    setStatus("Waiting for World App. Scan the code, or open the link on the device that holds your World App.");

    const completion = await request.pollUntilCompletion({ pollInterval: 2000, timeout: 300000 });
    if (qrWrap) qrWrap.hidden = true;
    if (!completion.success) {
      const code = String(completion.error || "");
      if (/reject|cancel|declin/i.test(code)) {
        setStatus("Cancelled in World App. This site received no completed response.");
      } else if (/timeout|timed_out/i.test(code)) {
        setStatus("The sign-in timed out before World App answered. You can try again.");
      } else {
        setStatus("World App did not complete the sign-in. You can try again.");
      }
      return;
    }

    stage = "checking";
    setStatus("Checking the response with World…");
    const verdict = await api("/api/auth/idkit/finish", { result: completion.result });
    if (verdict.signed_in) {
      setStatus("Signed in.");
      window.location.reload();
      return;
    }
    if (verdict.error === "portal_rejected" && verdict.mode === "create") {
      setStatus("World did not accept this sign-in. If this World ID has signed in here before from another browser, sign in from that browser.");
    } else if (verdict.error === "portal_rejected") {
      setStatus("World did not accept this sign-in. You can try again, or start over with a fresh proof.");
    } else {
      setStatus("We could not confirm the sign-in. No session was created.");
    }
  } catch (err) {
    if (qrWrap) qrWrap.hidden = true;
    setStatus(stage === "checking"
      ? "We could not confirm the sign-in. No session was created."
      : stage === "waiting"
        ? "This page did not receive a completed response from World App. No session was created."
        : "The sign-in could not start. Please try again.");
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

window.OVSignin = { start };
