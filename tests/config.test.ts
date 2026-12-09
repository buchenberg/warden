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

/** A complete config: every role section is required, so fixtures start from one. */
const ROLES = {
  warden: { baseUrl: "https://api.test/v1", model: "m", apiKey: "" },
  bookkeeper: { baseUrl: "https://api.test/v1", model: "bk", apiKey: "" },
  embedder: { baseUrl: "http://localhost:1234/v1", model: "e", apiKey: "" },
};
const full = (over: Record<string, unknown> = {}) => JSON.stringify({ ...ROLES, ...over });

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
    await writeFile(cfgFile, full({ warden: { baseUrl: "https://api.test/v1", model: "from-home", apiKey: "" } }));
    expect(userConfigPath(homeEnv(home))).toBe(cfgFile);
    expect(loadUserConfig(homeEnv(home))).toEqual({
      ...ROLES,
      warden: { baseUrl: "https://api.test/v1", model: "from-home", apiKey: "" },
    });
  });

  it("WARDEN_CONFIG overrides the path (absolute or working-directory relative)", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://api.test/v1", model: "override", apiKey: "" } }));
    expect(userConfigPath(env({ WARDEN_CONFIG: file }))).toBe(file);
    expect(loadUserConfig(env({ WARDEN_CONFIG: file }))).toEqual({
      ...ROLES,
      warden: { baseUrl: "https://api.test/v1", model: "override", apiKey: "" },
    });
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
      full({
        warden: {
          baseUrl: "https://example.test/v1",
          model: "deepseek-reasoner",
          apiKey: "sk-literal",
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
      ...ROLES,
      warden: {
        baseUrl: "https://example.test/v1",
        model: "deepseek-reasoner",
        apiKey: "sk-literal",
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
    await writeFile(file, full({ savesDir: "~" }));
    const cfg = loadUserConfig(homeEnv(home, { WARDEN_CONFIG: file }));
    expect(cfg.savesDir).toBe(home);
  });

  it("any endpoint is configurable — the code has no provider table to be missing from", async () => {
    await writeFile(
      file,
      full({ warden: { baseUrl: "https://llama.far.example/v1", model: "some-model", apiKey: "" } }),
    );
    expect(loadUserConfig(env({ WARDEN_CONFIG: file }))).toEqual({
      ...ROLES,
      warden: { baseUrl: "https://llama.far.example/v1", model: "some-model", apiKey: "" },
    });
  });

  it("a section's apiKey may be empty — the endpoint takes no key", async () => {
    await writeFile(file, full({ embedder: { baseUrl: "http://localhost:1234/v1", model: "e", apiKey: "" } }));
    expect(loadUserConfig(env({ WARDEN_CONFIG: file })).embedder?.apiKey).toBe("");
  });

  it("${VAR} in a value is replaced from the environment, so no key need be written down", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://x.test/v1", model: "m", apiKey: "${WARDEN_TEST_KEY}" } }));
    const cfg = loadUserConfig(env({ WARDEN_CONFIG: file, WARDEN_TEST_KEY: "sk-from-env" }));
    expect(cfg.warden?.apiKey).toBe("sk-from-env");
  });

  it("a ${VAR} reference to an unset variable is an error naming it", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://x.test/v1", model: "m", apiKey: "${MISSING_KEY}" } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("MISSING_KEY");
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
    await writeFile(file, full({ flavour: "vanilla" }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("flavour");
    expect(msg).toContain("warden");
    expect(msg).toContain("port");
  });

  it("a section missing any of the three fields names them", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://x.test/v1", apiKey: "" } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("missing model");
  });

  it("there is no timeout field — timeouts are built in", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://x.test/v1", model: "m", apiKey: "", timeoutMs: 5000 } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("warden.timeoutMs");
    expect(msg).toContain("baseUrl, model, apiKey");
  });

  it("a baseUrl must be an http(s) URL", async () => {
    await writeFile(file, full({ warden: { baseUrl: "api.example.com", model: "m", apiKey: "" } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("warden.baseUrl");
    expect(msg).toMatch(/http\(s\) URL/);
  });

  it("all three role sections are required — validated when the file loads", async () => {
    await writeFile(file, JSON.stringify({ savesDir: "~/saves" }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain('"warden"');
    expect(msg).toContain('"bookkeeper"');
    expect(msg).toContain('"embedder"');
    expect(msg).toMatch(/no fallback and no role is optional/);
  });

  it("one missing role is named alone", async () => {
    await writeFile(file, full({ bookkeeper: undefined }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain('"bookkeeper"');
    expect(msg).not.toContain('"embedder"');
  });

  it("a wrong string type is rejected", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://x.test/v1", model: 42, apiKey: "" } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("model");
    expect(msg).toMatch(/non-empty string/);
  });

  it.each(["apiKey", "api_key", "key", "token"])("moves a top-level key field '%s' into a model section", async (k) => {
    const f = path.join(dir, `${k}.json`);
    await writeFile(f, JSON.stringify({ [k]: "sk-secret" }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: f }));
    expect(msg).toContain(k);
    expect(msg).toContain('use a model section');
    expect(msg).toContain("warden");
  });

  it("a near-miss section name gets a did-you-mean", async () => {
    await writeFile(file, full({ bookeeper: ROLES.bookkeeper }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("unknown config key 'bookeeper'");
    expect(msg).toContain("did you mean 'bookkeeper'?");
  });

  it("a legacy top-level provider says where the endpoint fields went", async () => {
    await writeFile(file, JSON.stringify({ provider: "deepseek" }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toMatch(/no provider name/);
    expect(msg).toContain("baseUrl");
  });

  it("an unknown key inside a section is named with the allowed keys", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://x.test/v1", model: "m", apiKey: "", provider: "deepseek" } }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: file }));
    expect(msg).toContain("warden.provider");
    expect(msg).toContain("baseUrl");
  });

  it.each([0, 70000, 3.5])("rejects the out-of-range port %d", async (p) => {
    const f = path.join(dir, `port-${p}.json`);
    await writeFile(f, full({ port: p }));
    const msg = expectConfigError(env({ WARDEN_CONFIG: f }));
    expect(msg).toContain("port");
    expect(msg).toMatch(/integer between 1 and 65535/);
  });
});

describe("cache and userPref", () => {
  it("caches by path until resetUserConfigCache()", async () => {
    await writeFile(file, full({ warden: { baseUrl: "https://api.test/v1", model: "first", apiKey: "" } }));
    const e = env({ WARDEN_CONFIG: file });
    expect(loadUserConfig(e).warden?.model).toBe("first");
    await writeFile(file, full({ warden: { baseUrl: "https://api.test/v1", model: "second", apiKey: "" } }));
    expect(loadUserConfig(e).warden?.model).toBe("first");
    resetUserConfigCache();
    expect(loadUserConfig(e).warden?.model).toBe("second");
  });

  it("the cache keys by home too — ~ expands against each load's home", async () => {
    await writeFile(file, full({ savesDir: "~/saves" }));
    const homeA = path.join(dir, "home-a");
    const homeB = path.join(dir, "home-b");
    expect(loadUserConfig(homeEnv(homeA, { WARDEN_CONFIG: file })).savesDir).toBe(path.join(homeA, "saves"));
    expect(loadUserConfig(homeEnv(homeB, { WARDEN_CONFIG: file })).savesDir).toBe(path.join(homeB, "saves"));
  });

  it("userPref prefers the environment, then the file value as a string", async () => {
    await writeFile(file, full({ host: "file.example", port: 9999 }));
    expect(userPref("host", "WARDEN_HOST", env({ WARDEN_CONFIG: file }))).toBe("file.example");
    expect(userPref("host", "WARDEN_HOST", env({ WARDEN_CONFIG: file, WARDEN_HOST: "env.example" }))).toBe("env.example");
    expect(userPref("port", "WARDEN_PORT", env({ WARDEN_CONFIG: file }))).toBe("9999");
  });
});
