import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ConfigError,
  loadUserConfig,
  resetUserConfigCache,
  userConfigPath,
  userPref,
} from "../src/config.js";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "warden-config-"));
  file = path.join(dir, "config.json");
  resetUserConfigCache();
});

afterEach(() => resetUserConfigCache());

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
const homeEnv = (home: string, extra: Record<string, string> = {}) => env({ HOME: home, USERPROFILE: home, ...extra });

function expectConfigError(e: NodeJS.ProcessEnv): string {
  try {
    loadUserConfig(e);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).message;
  }
  throw new Error("expected loadUserConfig to throw a ConfigError");
}

describe("config file discovery", () => {
  it("a missing file loads as no settings", () => {
    expect(loadUserConfig(env({ WARDEN_CONFIG: file }))).toEqual({});
  });

  it("an env without a home variable loads nothing", () => {
    expect(userConfigPath(env({}))).toBeUndefined();
    expect(loadUserConfig(env({}))).toEqual({});
  });

  it("defaults to ~/.warden/config.json under the home directory", async () => {
    const home = path.join(dir, "home");
    await mkdir(path.join(home, ".warden"), { recursive: true });
    const cfgFile = path.join(home, ".warden", "config.json");
    await writeFile(cfgFile, JSON.stringify({ warden: { model: "from-home" } }));
    expect(userConfigPath(homeEnv(home))).toBe(cfgFile);
    expect(loadUserConfig(homeEnv(home))).toEqual({ warden: { model: "from-home" } });
  });

  it("WARDEN_CONFIG overrides the path (absolute or working-directory relative)", async () => {
    await writeFile(file, JSON.stringify({ warden: { model: "override" } }));
    expect(userConfigPath(env({ WARDEN_CONFIG: file }))).toBe(file);
    expect(loadUserConfig(env({ WARDEN_CONFIG: file }))).toEqual({ warden: { model: "override" } });
    expect(userConfigPath(env({ WARDEN_CONFIG: "relative.json" }))).toBe(path.join(process.cwd(), "relative.json"));
  });
});

describe("config file loading", () => {
  it("a whitespace-only file loads as no settings", async () => {
    await writeFile(file, "  \n\t\n");
    expect(loadUserConfig(env({ WARDEN_CONFIG: file }))).toEqual({});
  });

  it("a valid file loads every field, expanding ~ paths", async () => {
    const home = path.join(dir, "home");
    await writeFile(
      file,
      JSON.stringify({
        warden: {
          provider: "deepseek",
          model: "deepseek-reasoner",
          baseUrl: "https://example.test/v1",
          apiKeyEnv: "WARDEN_TEST_KEY",
          timeoutMs: 5000,
        },
        savesDir: "~/saves",
        scenariosDir: "/data/scenarios",
        contentDir: "~/packs",
        debug: true,
        host: "0.0.0.0",
        port: 8080,
      }),
    );
    const cfg = loadUserConfig(homeEnv(home, { WARDEN_CONFIG: file }));
    expect(cfg).toEqual({
      warden: {
        provider: "deepseek",
        model: "deepseek-reasoner",
        baseUrl: "https://example.test/v1",
        apiKeyEnv: "WARDEN_TEST_KEY",
        timeoutMs: 5000,
      },
      savesDir: path.join(home, "saves"),
      scenariosDir: "/data/scenarios",
      contentDir: path.join(home, "packs"),
      debug: true,
      host: "0.0.0.0",
      port: 8080,
    });
  });

  it("expands a bare ~ to the home directory", async () => {
    const home = path.join(dir, "home");
    await writeFile(file, JSON.stringify({ savesDir: "~" }));
    const cfg = loadUserConfig(homeEnv(home, { WARDEN_CONFIG: file }));
    expect(cfg.savesDir).toBe(home);
  });

  it("accepts the lmstudio provider", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "lmstudio" } }));
    expect(loadUserConfig(env({ WARDEN_CONFIG: file }))).toEqual({ warden: { provider: "lmstudio" } });
  });

  it("the unknown-provider error names the bad value and lists every allowed provider", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "groq" } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("groq");
    expect(msg).toContain("openai");
    expect(msg).toContain("lmstudio");
  });

  it("prototype-chain keys are not providers — 'toString' is unknown", async () => {
    await writeFile(file, JSON.stringify({ warden: { provider: "toString" } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toMatch(/unknown warden provider 'toString'/);
    expect(msg).toContain("openai");
  });

  it("invalid JSON names the file and the parser's message", async () => {
    await writeFile(file, "{oops");
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain(file);
    expect(msg).toMatch(/invalid JSON/);
  });

  it("a top-level array or scalar is not an object", async () => {
    await writeFile(file, '["nope"]');
    expect(expectConfigError(env({ WARDEN_CONFIG: file }))).toMatch(/must be a JSON object/);
    const scalar = path.join(dir, "scalar.json");
    await writeFile(scalar, "42");
    expect(expectConfigError(env({ WARDEN_CONFIG: scalar }))).toMatch(/must be a JSON object/);
  });

  it("an unknown key is named along with the allowed keys", async () => {
    await writeFile(file, JSON.stringify({ flavour: "vanilla" }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("flavour");
    expect(msg).toContain("warden");
    expect(msg).toContain("port");
  });

  it("a wrong number type is rejected", async () => {
    await writeFile(file, JSON.stringify({ warden: { timeoutMs: "soon" } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("timeoutMs");
    expect(msg).toMatch(/positive finite number/);
  });

  it("a wrong string type is rejected", async () => {
    await writeFile(file, JSON.stringify({ warden: { model: 42 } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("model");
    expect(msg).toMatch(/non-empty string/);
  });

  it.each(["apiKey", "api_key", "key", "token"])("rejects the key field '%s' — keys come from the environment", async (k) => {
    const f = path.join(dir, `${k}.json`);
    await writeFile(f, JSON.stringify({ [k]: "sk-secret" }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: f }));
    expect(msg).toContain(k);
    expect(msg).toMatch(/environment/);
    expect(msg).toContain("WARDEN_API_KEY");
    expect(msg).toContain("apiKeyEnv");
  });

  it.each([0, 70000, 3.5])("rejects the out-of-range port %d", async (p) => {
    const f = path.join(dir, `port-${p}.json`);
    await writeFile(f, JSON.stringify({ port: p }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: f }));
    expect(msg).toContain("port");
    expect(msg).toMatch(/integer between 1 and 65535/);
  });
});

describe("cache and userPref", () => {
  it("caches by path until resetUserConfigCache()", async () => {
    await writeFile(file, JSON.stringify({ warden: { model: "first" } }));
    const e = env({ WARDEN_CONFIG: file });
    expect(loadUserConfig(e).warden?.model).toBe("first");
    await writeFile(file, JSON.stringify({ warden: { model: "second" } }));
    expect(loadUserConfig(e).warden?.model).toBe("first");
    resetUserConfigCache();
    expect(loadUserConfig(e).warden?.model).toBe("second");
  });

  it("the cache keys by home too — ~ expands against each load's home", async () => {
    await writeFile(file, JSON.stringify({ savesDir: "~/saves" }));
    const homeA = path.join(dir, "home-a");
    const homeB = path.join(dir, "home-b");
    expect(loadUserConfig(homeEnv(homeA, { WARDEN_CONFIG: file })).savesDir).toBe(path.join(homeA, "saves"));
    expect(loadUserConfig(homeEnv(homeB, { WARDEN_CONFIG: file })).savesDir).toBe(path.join(homeB, "saves"));
  });

  it("userPref prefers the environment, then the file value as a string", async () => {
    await writeFile(file, JSON.stringify({ host: "file.example", port: 9999 }));
    expect(userPref("host", "WARDEN_HOST", env({ WARDEN_CONFIG: file }))).toBe("file.example");
    expect(userPref("host", "WARDEN_HOST", env({ WARDEN_CONFIG: file, WARDEN_HOST: "env.example" }))).toBe("env.example");
    expect(userPref("port", "WARDEN_PORT", env({ WARDEN_CONFIG: file }))).toBe("9999");
  });
});
