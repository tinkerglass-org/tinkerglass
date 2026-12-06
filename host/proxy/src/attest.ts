import { createHash } from "node:crypto";

export const MAX_BUNDLES = 100;
export const MAX_BUNDLE_BYTES = 1024 * 1024;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (object(value))
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}

export const bundleId = (bundle: unknown) => createHash("sha256").update(canonicalJson(bundle)).digest("hex");

/** Basic shape and a subject digest equal to the artifact digest; no signature or identity check. */
export function checkBundle(value: unknown, digest: string): Record<string, unknown> {
  if (!object(value) || typeof value.mediaType !== "string" ||
      !/^application\/vnd\.dev\.sigstore\.bundle(?:\.v0\.\d+\+json|\+json;version=\d+(?:\.\d+)*)$/.test(value.mediaType) ||
      !object(value.verificationMaterial) || !object(value.dsseEnvelope))
    throw new Error("invalid Sigstore bundle");
  const envelope = value.dsseEnvelope;
  if (typeof envelope.payloadType !== "string" || typeof envelope.payload !== "string" ||
      !Array.isArray(envelope.signatures) || !envelope.signatures.length)
    throw new Error("invalid Sigstore bundle envelope");
  let statement: unknown;
  try {
    const bytes = Buffer.from(envelope.payload, "base64");
    statement = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { throw new Error("invalid attestation statement"); }
  if (!object(statement) || !Array.isArray(statement.subject) ||
      !statement.subject.some((s) => object(s) && object(s.digest) && s.digest.sha256 === digest))
    throw new Error("attestation subject does not match the artifact digest");
  return value;
}
