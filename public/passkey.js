// Passkeys for Admin. Nothing here decides who gets in: our server does.
const text = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const bytes = (text) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

// Makes a passkey, and gives the line to paste into ADMIN_PASSKEYS. It has no
// private key in it. Until it's pasted there, the passkey opens nothing.
export async function makePasskey(did) {
  // The random end keeps a second passkey from replacing the first.
  const account = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(did)));
  const id = new Uint8Array([...account, ...crypto.getRandomValues(new Uint8Array(16))]);
  let made;
  try {
    made = await navigator.credentials.create({ publicKey: {
      rp: { name: "Talk Soon" },
      // The time tells two of them apart when choosing one.
      user: { id, name: `Admin, ${new Date().toLocaleString()}`, displayName: "Talk Soon Admin" },
      challenge: crypto.getRandomValues(new Uint8Array(32)), // Needed, but nothing checks it.
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      attestation: "none",
    } });
  } catch {}
  if (!made) throw new Error("No passkey was made. Try again.");
  const key = made.response.getPublicKey?.();
  if (made.response.getPublicKeyAlgorithm?.() !== -7 || !key) throw new Error("Talk Soon can't use that kind of passkey. Try making it somewhere else.");
  return `${did}/${text(made.rawId)}/${text(key)}`;
}

// Opens Admin for an hour, if our server agrees. `api` is the page's way of
// asking it.
export async function unlockAdmin(api) {
  const { challenge } = await api("POST", "/api/admin/passkey/start", {});
  let used;
  try {
    used = await navigator.credentials.get({ publicKey: { challenge: bytes(challenge), userVerification: "required" } });
  } catch {}
  if (!used) throw new Error("No passkey was used, so Admin is still locked. Try again.");
  const { clientDataJSON, authenticatorData, signature, userHandle } = used.response;
  await api("POST", "/api/admin/passkey/unlock", {
    id: text(used.rawId),
    clientData: text(clientDataJSON),
    authenticatorData: text(authenticatorData),
    signature: text(signature),
    ...(userHandle && { userHandle: text(userHandle) }),
  });
}
