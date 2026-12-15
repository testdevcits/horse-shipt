const { randomBytes, createCipheriv, createDecipheriv } = require("crypto");
const { payloadKey } = require("./config");
const encryptPayload = (data) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", payloadKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  return { version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), body: encrypted.toString("base64") };
};
const decryptPayload = (envelope) => {
  if (envelope?.version !== 1) throw new Error("Unsupported job payload");
  const decipher = createDecipheriv("aes-256-gcm", payloadKey(), Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.body, "base64")), decipher.final()]).toString("utf8"));
};
module.exports = { encryptPayload, decryptPayload };
