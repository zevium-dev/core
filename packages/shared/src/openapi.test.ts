import { describe, expect, it } from "vitest";
import {
  extractPricing,
  extractHealthCheckTarget,
  joinUpstreamUrl,
  matchOperation,
  matchPathTemplate,
  normalizePath,
  trimTrailingSlashes,
  parseSpec,
} from "./openapi.js";
import {
  MAX_DAILY_FREE_TIER_CALLS,
  MAX_ENDPOINT_COST_CREDITS,
} from "./pricing.js";

const SAMPLE = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Demo", version: "1.0.0" },
  servers: [{ url: "https://api.example.com/v1" }],
  paths: {
    "/health": {
      get: {
        summary: "Health",
        "x-zevium-cost": 1,
      },
    },
    "/users/{id}": {
      get: {
        operationId: "getUser",
        "x-zevium-cost": 5,
        "x-zevium-free-tier": 10,
      },
      post: {
        "x-zevium-cost": 2,
      },
    },
    "/items/{itemId}/tags/{tag}": {
      put: {
        summary: "Tag item",
      },
    },
  },
});

describe("parseSpec", () => {
  it("parses servers, paths, and methods", () => {
    const spec = parseSpec(SAMPLE);
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info?.title).toBe("Demo");
    expect(spec.servers).toEqual([{ url: "https://api.example.com/v1" }]);
    expect(spec.paths["/users/{id}"]?.get?.operationId).toBe("getUser");
    expect(spec.paths["/users/{id}"]?.post).toBeTruthy();
  });

  it("throws on bad JSON", () => {
    expect(() => parseSpec("{nope")).toThrow(/invalid OpenAPI JSON/);
  });

  it("throws on non-object root", () => {
    expect(() => parseSpec("[]")).toThrow(/root must be an object/);
  });

  it("preserves path-level parameters without treating them as operations", () => {
    const spec = parseSpec(
      JSON.stringify({
        paths: {
          "/x": {
            parameters: [{ name: "q", in: "query" }],
            get: { summary: "ok" },
          },
        },
      }),
    );
    expect(spec.paths["/x"]?.get?.summary).toBe("ok");
    expect(spec.paths["/x"]?.parameters).toEqual([{ name: "q", in: "query" }]);
    expect(matchOperation(spec, "parameters", "/x")).toBeNull();
  });
});

describe("matchPathTemplate", () => {
  it("matches static and param segments", () => {
    expect(matchPathTemplate("/users/{id}", "/users/42")).toEqual({
      id: "42",
    });
    expect(
      matchPathTemplate("/items/{itemId}/tags/{tag}", "/items/a/tags/b"),
    ).toEqual({ itemId: "a", tag: "b" });
  });

  it("rejects length or literal mismatches", () => {
    expect(matchPathTemplate("/users/{id}", "/users/42/extra")).toBeNull();
    expect(matchPathTemplate("/users/{id}", "/posts/42")).toBeNull();
    expect(matchPathTemplate("/users", "/users/42")).toBeNull();
  });

  it("normalizes trailing slashes", () => {
    expect(matchPathTemplate("/users/{id}/", "/users/1")).toEqual({ id: "1" });
    expect(matchPathTemplate("/", "/")).toEqual({});
  });
});

describe("matchOperation", () => {
  const spec = parseSpec(SAMPLE);

  it("matches method + path and returns pricing + upstream", () => {
    const hit = matchOperation(spec, "GET", "/users/abc");
    expect(hit).not.toBeNull();
    expect(hit!.method).toBe("get");
    expect(hit!.pathTemplate).toBe("/users/{id}");
    expect(hit!.params).toEqual({ id: "abc" });
    expect(hit!.pricing).toEqual({ cost: 5, freeTier: 10 });
    expect(hit!.upstreamBaseUrl).toBe("https://api.example.com/v1");
    expect(hit!.operation.operationId).toBe("getUser");
  });

  it("does not match an operation when its price is missing", () => {
    const hit = matchOperation(spec, "PUT", "/items/1/tags/hot");
    expect(hit).toBeNull();
  });

  it("is case-insensitive on method", () => {
    expect(matchOperation(spec, "Post", "/users/1")?.method).toBe("post");
  });

  it("returns null for unknown route or method", () => {
    expect(matchOperation(spec, "GET", "/nope")).toBeNull();
    expect(matchOperation(spec, "DELETE", "/users/1")).toBeNull();
  });

  it("matches concrete paths before templates regardless of document order", () => {
    const templatedFirst = parseSpec(
      JSON.stringify({
        paths: {
          "/pets/{id}": { get: { "x-zevium-cost": 99 } },
          "/pets/mine": { get: { "x-zevium-cost": 2 } },
        },
      }),
    );
    const concreteFirst = parseSpec(
      JSON.stringify({
        paths: {
          "/pets/mine": { get: { "x-zevium-cost": 2 } },
          "/pets/{id}": { get: { "x-zevium-cost": 99 } },
        },
      }),
    );

    for (const candidate of [templatedFirst, concreteFirst]) {
      const hit = matchOperation(candidate, "GET", "/pets/mine");
      expect(hit?.pathTemplate).toBe("/pets/mine");
      expect(hit?.pricing).toEqual({ cost: 2 });
    }
  });

  it("does not route unpriced concrete paths through priced templates", () => {
    const paths = {
      "/pets/{id}": { get: { "x-zevium-cost": 9 } },
      "/pets/mine": { get: {} },
      "/free": { get: { "x-zevium-cost": 0 } },
    };
    for (const entries of [
      Object.entries(paths),
      Object.entries(paths).reverse(),
    ]) {
      const spec = parseSpec(
        JSON.stringify({ paths: Object.fromEntries(entries) }),
      );
      expect(matchOperation(spec, "GET", "/pets/mine")).toBeNull();
      expect(matchOperation(spec, "GET", "/pets/other")?.pricing.cost).toBe(9);
      expect(matchOperation(spec, "GET", "/free")?.pricing.cost).toBe(0);
    }
  });

  it("uses stable specificity ordering for ambiguous templates", () => {
    const pathOrders = [
      {
        "/{scope}/pets/42": { get: { "x-zevium-cost": 50 } },
        "/users/{kind}/42": { get: { "x-zevium-cost": 3 } },
      },
      {
        "/users/{kind}/42": { get: { "x-zevium-cost": 3 } },
        "/{scope}/pets/42": { get: { "x-zevium-cost": 50 } },
      },
    ];

    for (const paths of pathOrders) {
      const hit = matchOperation(
        parseSpec(JSON.stringify({ paths })),
        "GET",
        "/users/pets/42",
      );
      expect(hit?.pathTemplate).toBe("/users/{kind}/42");
      expect(hit?.pricing).toEqual({ cost: 3 });
    }
  });
});

describe("extractPricing", () => {
  it("exposes missing pricing as null, even with a free tier", () => {
    expect(extractPricing({})).toBeNull();
    expect(extractPricing({ "x-zevium-free-tier": 10 })).toBeNull();
  });

  it("keeps cost 0 as a valid free-tier cost (no rewrite to 1)", () => {
    expect(extractPricing({ "x-zevium-cost": 0 })).toEqual({ cost: 0 });
  });

  it("accepts positive integer cost and freeTier", () => {
    expect(
      extractPricing({ "x-zevium-cost": 3, "x-zevium-free-tier": 2 }),
    ).toEqual({ cost: 3, freeTier: 2 });
  });

  it.each([0, 1, MAX_ENDPOINT_COST_CREDITS])(
    "accepts configured pricing boundary %s",
    (value) => {
      expect(
        extractPricing({
          "x-zevium-cost": value,
          "x-zevium-free-tier": value,
        }),
      ).toEqual(value === 0 ? { cost: 0 } : { cost: value, freeTier: value });
    },
  );

  it("rejects values above economic ceilings", () => {
    expect(() =>
      extractPricing({ "x-zevium-cost": MAX_ENDPOINT_COST_CREDITS + 1 }),
    ).toThrow(/at most/);
    expect(() =>
      extractPricing({
        "x-zevium-cost": 1,
        "x-zevium-free-tier": MAX_DAILY_FREE_TIER_CALLS + 1,
      }),
    ).toThrow(/at most/);
  });

  it("treats freeTier 0 as no free tier", () => {
    expect(
      extractPricing({ "x-zevium-cost": 1, "x-zevium-free-tier": 0 }),
    ).toEqual({ cost: 1 });
  });

  it("rejects fractional cost", () => {
    expect(() => extractPricing({ "x-zevium-cost": 3.9 })).toThrow(/integer/);
  });

  it("rejects fractional freeTier", () => {
    expect(() =>
      extractPricing({ "x-zevium-cost": 1, "x-zevium-free-tier": 2.2 }),
    ).toThrow(/integer/);
  });

  it("rejects negative cost", () => {
    expect(() => extractPricing({ "x-zevium-cost": -2 })).toThrow(
      /non-negative/,
    );
  });

  it("rejects negative freeTier", () => {
    expect(() =>
      extractPricing({ "x-zevium-cost": 1, "x-zevium-free-tier": -1 }),
    ).toThrow(/non-negative/);
  });

  it.each([1.5, -1, Number.MAX_SAFE_INTEGER + 1, Infinity, "1", null])(
    "rejects unsafe cost %s",
    (value) => {
      expect(() => extractPricing({ "x-zevium-cost": value as never })).toThrow(
        /safe non-negative integer|non-negative/,
      );
    },
  );

  it.each([1.5, -1, Number.MAX_SAFE_INTEGER + 1, Infinity, "1", null])(
    "rejects unsafe free tier %s",
    (value) => {
      expect(() =>
        extractPricing({
          "x-zevium-cost": 1,
          "x-zevium-free-tier": value as never,
        }),
      ).toThrow(/safe non-negative integer|non-negative/);
    },
  );
});

describe("normalizePath / joinUpstreamUrl", () => {
  it("trims long trailing slash runs in linear time", () => {
    expect(
      trimTrailingSlashes(`https://api.example.com${"/".repeat(10_000)}`),
    ).toBe("https://api.example.com");
    expect(normalizePath(`/users${"/".repeat(10_000)}`)).toBe("/users");
  });

  it("normalizePath", () => {
    expect(normalizePath("")).toBe("/");
    expect(normalizePath("foo")).toBe("/foo");
    expect(normalizePath("/foo/")).toBe("/foo");
  });

  it("joins base + path", () => {
    expect(joinUpstreamUrl("https://api.example.com/v1", "/users/1")).toBe(
      "https://api.example.com/v1/users/1",
    );
    expect(joinUpstreamUrl("https://api.example.com/", "/")).toMatch(
      /https:\/\/api\.example\.com\/?/,
    );
  });
});

describe("extractHealthCheckTarget", () => {
  it("joins the one explicit safe operation to the upstream base", () => {
    const spec = parseSpec(
      JSON.stringify({
        servers: [{ url: "https://api.example.com/v1" }],
        paths: {
          "/health": {
            head: { "x-zevium-health-check": true, "x-zevium-cost": 0 },
          },
        },
      }),
    );
    expect(extractHealthCheckTarget(spec)).toEqual({
      url: "https://api.example.com/v1/health",
      method: "HEAD",
      path: "/health",
    });
  });

  it("attaches required query parameter examples for health check operations", () => {
    const spec = parseSpec(
      JSON.stringify({
        servers: [{ url: "https://api.open-meteo.com/v1" }],
        paths: {
          "/forecast": {
            parameters: [
              {
                name: "latitude",
                in: "query",
                required: true,
                schema: { type: "number", example: 10 },
              },
            ],
            get: {
              "x-zevium-health-check": true,
              "x-zevium-cost": 3,
              parameters: [
                {
                  name: "latitude",
                  in: "query",
                  required: true,
                  schema: { type: "number", example: 52.52 },
                },
                {
                  name: "longitude",
                  in: "query",
                  required: true,
                  schema: { type: "number", default: 13.41 },
                },
                {
                  name: "hourly",
                  in: "query",
                  required: false,
                  schema: { type: "string", example: "temperature_2m" },
                },
              ],
            },
          },
        },
      }),
    );
    expect(extractHealthCheckTarget(spec)).toEqual({
      url: "https://api.open-meteo.com/v1/forecast?latitude=52.52&longitude=13.41",
      method: "GET",
      path: "/forecast",
    });
  });

  it("returns null without opt-in and rejects ambiguous or parameterized targets", () => {
    expect(extractHealthCheckTarget(parseSpec(SAMPLE))).toBeNull();
    expect(() =>
      extractHealthCheckTarget(
        parseSpec(
          JSON.stringify({
            servers: [{ url: "https://api.example.com" }],
            paths: {
              "/one": { get: { "x-zevium-health-check": true } },
              "/two": { head: { "x-zevium-health-check": true } },
            },
          }),
        ),
      ),
    ).toThrow("exactly one");
    expect(() =>
      extractHealthCheckTarget(
        parseSpec(
          JSON.stringify({
            servers: [{ url: "https://api.example.com" }],
            paths: {
              "/users/{id}": { get: { "x-zevium-health-check": true } },
            },
          }),
        ),
      ),
    ).toThrow("parameter-free");
  });
});
