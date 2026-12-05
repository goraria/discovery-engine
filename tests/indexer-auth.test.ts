import { Hono } from "hono";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  generateKeyPair,
  exportJWK,
  SignJWT,
} from "@gorth-com/principle/cores/jose";
const ingest = vi.hoisted(() => vi.fn());
vi.mock("@/models/discovery-sync-event", () => ({ rawIngestDocuments: ingest }));
vi.mock("@/services/personalization", () => ({ rawPersonalizedRecommendations: vi.fn() }));
vi.mock("@/lib/auth/platform-application", () => ({
  getPlatformClient: async (clientId: string) => {
    if (clientId === "commerce-machine") {
      return { application: null, machineEnabled: true, userEnabled: false };
    }
    if (clientId === "video-index-server") {
      return { application: "video", machineEnabled: true, userEnabled: true };
    }
    return undefined;
  },
  getPlatformServiceOrigin: async () => "https://index.example",
}));
vi.mock("@/utils/environment", () => ({
  oauthClientBindings: undefined,
  authUrl: "https://index-sso.example",
  serviceUrl: "https://index.example",
  nodeEnv: "production",
}));
import { requireIndexer } from "@/middlewares/indexer";
import { actIngestDocuments } from "@/controllers/sync";

let pair: Awaited<ReturnType<typeof generateKeyPair>>;
let key: Awaited<ReturnType<typeof exportJWK>>;
beforeAll(async () => {
  pair = await generateKeyPair("ES256");
  key = { ...(await exportJWK(pair.publicKey)), kid: "worker", alg: "ES256" };
});
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input) !== "https://index-sso.example/auth/jwks")
      throw new Error("unexpected auth network request");
    return Response.json({ keys: [key] });
  });
});
async function token(
  claims: Record<string, unknown> = {},
  audience = "https://index.example",
  age = 0,
) {
  const now = Math.floor(Date.now() / 1000) - age;
  return new SignJWT({
    sub: "video-index-server",
    azp: "video-index-server",
    scope: "video:discovery:write",
    ...claims,
  })
    .setProtectedHeader({ alg: "ES256", kid: "worker", typ: "at+jwt" })
    .setIssuer("https://index-sso.example/auth")
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(typeof claims.exp === "number" ? claims.exp : now + 600)
    .sign(pair.privateKey);
}
async function response(credential?: string) {
  return new Hono()
    .post("/sync", requireIndexer(), (c) =>
      Response.json(
        { application: c.get("app")! },
        { headers: { "content-type": "application/json; charset=UTF-8" } },
      ),
    )
    .request("/sync", {
      method: "POST",
      headers: credential ? { Authorization: `Bearer ${credential}` } : {},
    });
}
it("uses Better Auth signature/audience verification for a bound machine grant", async () => {
  const result = await response(await token());
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ application: "video" });
});

it("requires an authorized machine token to submit a versioned delete event", async () => {
  const router = new Hono().post("/discovery/sync", requireIndexer(), actIngestDocuments);
  const event = {
    id: "313d12b9-98a1-4d74-81a9-8f3ad876a60e",
    resourceType: "video",
    resourceId: "fixture-video",
    revision: 2,
    operation: "delete",
  };
  const submit = (headers: HeadersInit) => router.request("/discovery/sync", {
    method: "POST",
    headers,
    body: JSON.stringify([event]),
  });

  expect((await submit({ "Content-Type": "application/json" })).status).toBe(401);
  expect((await submit({
    "Content-Type": "application/json",
    Authorization: `Bearer ${await token({ scope: "video:write" })}`,
  })).status).toBe(403);
  expect(ingest).not.toHaveBeenCalled();

  ingest.mockResolvedValueOnce({ accepted: 1 });
  const accepted = await submit({
    "Content-Type": "application/json",
    Authorization: `Bearer ${await token()}`,
  });
  expect(accepted.status).toBe(202);
  expect(ingest).toHaveBeenCalledOnce();
  expect(ingest).toHaveBeenCalledWith([event], "video");
});
it.each([
  { sub: "user", sid: "session" },
  { azp: "gorth-video-streaming-platform" },
  { scope: "video:write" },
  { scope: "chat:discovery:write video:discovery:write" },
])("rejects user/public-client/wrong-scope token %o", async (claims) => {
  expect((await response(await token(claims))).status).toBe(403);
});
it("rejects expired, foreign-audience and missing credentials", async () => {
  expect((await response()).status).toBe(401);
  expect(
    (await response(await token({}, "https://foreign.example"))).status,
  ).toBe(401);
  expect(
    (await response(await token({}, "https://index.example", 601))).status,
  ).toBe(401);
});

it("denies a named client trying another application's scope", async () => {
  expect((await response(await token({ scope: "task:discovery:write" }))).status).toBe(403);
});

it("uses the exact SSO-granted application scope for a machine-only client", async () => {
  const result = await response(await token({
    azp: "commerce-machine", sub: "commerce-machine", scope: "task:discovery:write",
  }));
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ application: "task" });
});
it.each([
  { status: "suspended" },
  { exp: Math.floor(Date.now() / 1000) + 3600 },
  { azp: "" },
])(
  "rejects inactive, overlong or incomplete machine grants %j",
  async (claims) => {
    expect((await response(await token(claims))).status).toBeGreaterThanOrEqual(
      400,
    );
  },
);
