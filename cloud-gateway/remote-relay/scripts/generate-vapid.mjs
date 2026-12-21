import crypto from "node:crypto";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
});

const jwkPub = publicKey.export({ format: "jwk" });
const jwkPriv = privateKey.export({ format: "jwk" });

const rawPub = Buffer.concat([
  Buffer.from([0x04]),
  Buffer.from(jwkPub.x, "base64url"),
  Buffer.from(jwkPub.y, "base64url"),
]);

console.log("VAPID_PUBLIC_KEY=" + rawPub.toString("base64url"));
console.log("VAPID_PRIVATE_KEY=" + jwkPriv.d);
console.log("VAPID_SUBJECT=mailto:admin@mstudiohub.com");
