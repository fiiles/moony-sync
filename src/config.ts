import { readFileSync } from "node:fs";
import { MAX_OPERATOR_TOKEN_LENGTH, MIN_OPERATOR_TOKEN_LENGTH } from "./limits.js";

export interface Config {
  port: number;
  dataDir: string;
  publicUrl: string | null;
  trustProxy: boolean;
  require2fa: boolean;
  setupCode: string | null;
  /** Bearer token of the operator interface (/operator/v1); null = the interface is off. */
  operatorToken: string | null;
  version: string;
}

/** 1/0/true/false in any case. Anything else is refused: guessing what "yes" or "on" should
 *  mean could silently leave a security setting off. */
function flag(name: string, v: string | undefined): boolean {
  if (v === undefined || v === "") return false;
  const s = v.toLowerCase();
  if (s === "1" || s === "true") return true;
  if (s === "0" || s === "false") return false;
  throw new Error(`${name} must be 1, 0, true or false`);
}
const text = (v: string | undefined): string | null => (v ? v : null);

/** Visible ASCII only (no spaces), so the value cannot be cut or padded by a shell or an env file.
 *  The message never contains the value. */
function operatorToken(v: string | undefined): string | null {
  if (v === undefined || v === "") return null;
  if (v.length < MIN_OPERATOR_TOKEN_LENGTH || v.length > MAX_OPERATOR_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(v)) {
    throw new Error(`OPERATOR_TOKEN must be ${MIN_OPERATOR_TOKEN_LENGTH} to ${MAX_OPERATOR_TOKEN_LENGTH} visible characters`);
  }
  return v;
}

function packageVersion(): string {
  const url = new URL("../package.json", import.meta.url);
  return (JSON.parse(readFileSync(url, "utf8")) as { version: string }).version;
}

/** Environment variables, all optional (README.md, "Settings"). */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const port = env.PORT ? Number(env.PORT) : 8787;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("invalid_port");
  return {
    port,
    dataDir: text(env.DATA_DIR) ?? "/data",
    publicUrl: text(env.PUBLIC_URL),
    trustProxy: flag("TRUST_PROXY", env.TRUST_PROXY),
    require2fa: flag("REQUIRE_2FA", env.REQUIRE_2FA),
    setupCode: text(env.SETUP_CODE),
    operatorToken: operatorToken(env.OPERATOR_TOKEN),
    version: packageVersion(),
  };
}
