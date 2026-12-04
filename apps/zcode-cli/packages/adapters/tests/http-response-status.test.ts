import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeHttpClientAdapter } from "../src/http/index.js";
import { createNetworkProxyFetch } from "../src/network/proxy-fetch.js";

// 上游状态码不在 WHATWG `Response` 能表示的范围里时（docs/design/v2/model/http-proxy.md「行为」）。
//
// 回归（2026-09-29 实测）：子代理 WebFetch 一个 LinkedIn 个人页，LinkedIn 对爬虫回 999；adapter 在
// `http.request` 回调里 `new Response(stream, { status: 999 })`，构造函数抛 RangeError，没人接得住，
// agent 进程以 uncaughtException 退出，整个工作区的会话和 run 一起断了。204 / 304 带着流去构造也一样抛。
//
// 只有 adapter 自己发请求（这里是走代理）才经过这条路径；原生 fetch 本来就能带回 999。
// 这里的「代理」直接给出答复，不再转发：状态码是它说了算。

const BODY = "blocked";
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
});

describe("HttpClientPort through a proxy", () => {
  it("returns a nonstandard status such as 999 as an ordinary response", async () => {
    const proxy = await answeringProxy(999);
    const adapter = createNodeHttpClientAdapter({ env: { ZCODE_HTTP_PROXY: proxy } });

    const response = await adapter.request({ url: "http://profiles.example/in/someone" });

    expect(response.status).toBe(999);
    expect(new TextDecoder().decode(response.body)).toBe(BODY);
  });

  it.each([204, 304])("returns %i with an empty body", async (status) => {
    const proxy = await answeringProxy(status);
    const adapter = createNodeHttpClientAdapter({ env: { ZCODE_HTTP_PROXY: proxy } });

    const response = await adapter.request({ url: "http://profiles.example/in/someone" });

    expect(response.status).toBe(status);
    expect(response.bytes).toBe(0);
  });
});

describe("proxy-aware fetch", () => {
  it.each([204, 304])("resolves %i as a Response with no body", async (status) => {
    const proxyFetch = createNetworkProxyFetch({ httpProxy: await answeringProxy(status) });

    const response = await proxyFetch("http://api.example/v1/ping");

    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
  });

  it("fails only this request when the status cannot be a Response", async () => {
    const proxyFetch = createNetworkProxyFetch({ httpProxy: await answeringProxy(999) });

    await expect(proxyFetch("http://api.example/v1/ping")).rejects.toMatchObject({
      code: "ZCODE_UNSUPPORTED_HTTP_STATUS",
      name: "TypeError",
      status: 999,
    });
    // 同一个 fetch 之后照常可用：失败的只是那一次请求。
    const next = createNetworkProxyFetch({ httpProxy: await answeringProxy(200) });
    expect((await next("http://api.example/v1/ping")).status).toBe(200);
  });

  it("streams stacked encodings before EOF and closes the connection when cancelled", async () => {
    const encoded = brotliCompressSync(deflateSync(gzipSync(gzipSync(gzipSync(BODY)))));
    const closed = Promise.withResolvers<void>();
    const proxy = await listenProxy((_request, response) => {
      response.once("close", () => closed.resolve());
      response.writeHead(200, { "content-encoding": "X-Gzip, gzip, identity, gzip, deflate, br" });
      response.write(encoded);
    });
    const proxyFetch = createNetworkProxyFetch({ httpProxy: proxy });
    const response = await proxyFetch("http://api.example/v1/ping");
    const reader = response.body!.getReader();
    try {
      const chunk = await reader.read();
      expect(new TextDecoder().decode(chunk.value)).toBe(BODY);
      expect(response.headers.has("content-encoding")).toBe(false);
    } finally {
      await reader.cancel();
    }
    await closed.promise;
  });

  it("leaves HEAD metadata intact without decoding a nonexistent body", async () => {
    const encoded = gzipSync(BODY);
    const proxy = await listenProxy((_request, response) => {
      response.writeHead(200, { "content-encoding": "gzip", "content-length": encoded.length });
      response.end(encoded);
    });
    const proxyFetch = createNetworkProxyFetch({ httpProxy: proxy });

    const head = await proxyFetch("http://api.example/v1/ping", { method: "HEAD" });
    await expect(head.text()).resolves.toBe("");
    expect(head.headers.get("content-encoding")).toBe("gzip");
    expect(head.headers.get("content-length")).toBe(String(encoded.length));

    const response = await proxyFetch("http://api.example/v1/ping");
    await expect(response.text()).resolves.toBe(BODY);
    expect(response.headers.has("content-length")).toBe(false);
  });

  it.each(["content-length", "transfer-encoding"])(
    "reads an empty gzip response with %s",
    async (header) => {
      const proxy = await listenProxy((_request, response) => {
        response.writeHead(200, {
          "content-encoding": "gzip",
          [header]: header === "content-length" ? "0" : "chunked",
        });
        response.end();
      });
      const proxyFetch = createNetworkProxyFetch({ httpProxy: proxy });

      const response = await proxyFetch("http://api.example/v1/ping");
      await expect(response.text()).resolves.toBe("");
    },
  );

  it("rejects the body of a truncated gzip response", async () => {
    const proxy = await listenProxy((_request, response) => {
      response.writeHead(200, { "content-encoding": "gzip" });
      response.end(gzipSync(BODY).subarray(0, -1));
    });
    const proxyFetch = createNetworkProxyFetch({ httpProxy: proxy });

    const response = await proxyFetch("http://api.example/v1/ping");
    await expect(response.text()).rejects.toThrow();
  });

  it.each(["unknown-coding", "gzip, gzip, gzip, gzip, gzip, gzip"])(
    "rejects the response with unsupported Content-Encoding %s",
    async (encoding) => {
      const proxy = await listenProxy((_request, response) => {
        response.writeHead(200, { "content-encoding": encoding });
        response.end(BODY);
      });
      const proxyFetch = createNetworkProxyFetch({ httpProxy: proxy });

      await expect(proxyFetch("http://api.example/v1/ping")).rejects.toThrow(TypeError);
    },
  );
});

/** 一个直接答复的「代理」：每个请求都回 `status`，允许正文的状态带上 {@link BODY}。 */
async function answeringProxy(status: number): Promise<string> {
  return listenProxy((_request, response) => {
    response.writeHead(status, { "content-type": "text/plain" });
    response.end(status === 204 || status === 304 ? undefined : BODY);
  });
}

async function listenProxy(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
