// Inlined with the browser transport in the standalone confirmation page.
let browserKey = "";
function savedAccount() {
  try { return localStorage.getItem("everos.desktop.key") || ""; }
  catch { return ""; }
}

// Bind the account to the original service review. Other local pages must
// never receive this credential, even when storage is populated.
async function sendReview(action, body) {
  const canUseAccount = location.pathname === "/plugins/join";
  if (action === "review" && canUseAccount && !browserKey) {
    const key = savedAccount();
    if (key.startsWith("evk_")) browserKey = key;
  }
  if (action === "confirm" && body.accept && canUseAccount) {
    if (savedAccount() !== browserKey) throw Error();
    if (browserKey) body = { ...body, use_browser: true };
  }
  const response = await sendBrowserHttp(location.pathname + "/" + action, {
    method:"POST",headers:{"content-type":"application/json",
      ...(browserKey ? {authorization:"Bearer "+browserKey} : {})},
    signal:AbortSignal.timeout(15000),
    body:JSON.stringify(body)
  });
  if (!response.ok) {
    const problem = {403:"unavailable",409:"already_submitted",410:"expired",422:"invalid_input"}[response.status] || "unknown";
    throw Object.assign(Error(), {problem});
  }
  const data = (await response.json()).data;
  if (action === "review" && canUseAccount && !data.legacy && !data.account && savedAccount()) {
    return { ...data, requires_sign_in: true };
  }
  return data;
}
