import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { parseArgs } from "node:util";

const USAGE = `Usage:
  node scripts/token-generator.ts keygen
  node scripts/token-generator.ts mint --private-key <base64> --aud <registry host> --repo <pattern> [--repo <pattern>...] [--account <id>] [--expires-days <n>]`;

const SECONDS_PER_DAY = 24 * 60 * 60;

const toBase64Url = (input: Buffer | string): string => Buffer.from(input).toString("base64url");

const encodeJwk = (jwk: object): string => Buffer.from(JSON.stringify(jwk)).toString("base64");

const fail = (message: string): never => {
  console.error(message);
  return process.exit(1);
};

const keygen = (): void => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  console.log(`PRIVATE_KEY=${encodeJwk(privateKey.export({ format: "jwk" }))}`);
  console.log(`PUBLIC_KEY=${encodeJwk(publicKey.export({ format: "jwk" }))}`);
};

const mint = (args: string[]): void => {
  const { values } = parseArgs({
    args,
    options: {
      "private-key": { type: "string" },
      "repo": { type: "string", multiple: true },
      "aud": { type: "string" },
      "account": { type: "string", default: "customer" },
      "expires-days": { type: "string", default: "365" },
    },
  });

  const encodedKey = values["private-key"];
  const repositories = values.repo;
  const aud = values.aud;
  const days = Number(values["expires-days"]);
  if (!encodedKey || !repositories?.length || !aud || !Number.isFinite(days) || days <= 0) {
    return fail(USAGE);
  }

  const key = createPrivateKey({ key: JSON.parse(Buffer.from(encodedKey, "base64").toString("utf8")), format: "jwk" });
  const header = { alg: "ES256", typ: "JWT" };
  const payload = {
    username: "v0",
    account_id: values.account,
    capabilities: ["pull"],
    aud,
    exp: Math.floor(Date.now() / 1000) + Math.floor(days * SECONDS_PER_DAY),
    repositories,
  };
  const signingInput = `${toBase64Url(JSON.stringify(header))}.${toBase64Url(JSON.stringify(payload))}`;
  const signature = sign("sha256", Buffer.from(signingInput), { key, dsaEncoding: "ieee-p1363" });
  console.log(`${signingInput}.${toBase64Url(signature)}`);
};

const [command, ...rest] = process.argv.slice(2);
if (command === "keygen") {
  keygen();
} else if (command === "mint") {
  mint(rest);
} else {
  fail(USAGE);
}
