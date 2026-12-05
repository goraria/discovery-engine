import { Context } from "hono"
import type { Binding } from "@/modules/utils/interface"
import type { Session } from "@/utils/interface"
import { beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/database", () => ({ pool: { query: f.query } }));
import { actSearchSocialPosts } from "@/controllers/social";
import { parseSocialSearch } from "@/schemas/social";
beforeEach(() => {
  vi.clearAllMocks();
  f.query.mockResolvedValue({ rows: [{ resourceId: "post" }] });
});
it("rejects another application backend before querying the private index", async () => {
  await expect(
    actSearchSocialPosts(searchContext("task", new Request("https://discovery.test", {
        method: "POST",
        body: JSON.stringify({ query: "hello" }),
      }))),
  ).rejects.toMatchObject({ status: 403 });
  expect(f.query).not.toHaveBeenCalled();
});
it("returns only IDs from a Social private index with bounded input", async () => {
  const result = await actSearchSocialPosts(searchContext("social", new Request("https://discovery.test", {
      method: "POST",
      body: JSON.stringify({ query: "hello", limit: 10 }),
    })));
  expect(await result.json()).toEqual({ data: [{ resourceId: "post" }] });
  expect(f.query.mock.calls[0]![0]).toContain("i.application='social'");
  expect(f.query.mock.calls[0]![0]).toContain("d.visibility='private'");
  expect(f.query.mock.calls[0]![1]).toEqual(["hello", 10]);
  expect(() => parseSocialSearch({ query: "x".repeat(201) })).toThrow();
});

function searchContext(application: Session["app"], request: Request) {
  const context = new Context<Binding>(request)
  context.set("app", application)
  return context
}
