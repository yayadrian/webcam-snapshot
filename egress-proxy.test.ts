import { assertEquals } from "@std/assert";
import { buildCaptureFfmpegArgs } from "./webcam-snapshot.ts";
import {
  dns,
  fromFfmpegUrl,
  isBlockedIpAddress,
  proxiedFfmpegOptions,
  relayRequest,
  resolvePublicAddress,
  rewritePlaylist,
  startEgressGate,
  startEgressProxy,
  toFfmpegUrl,
  type UpstreamFetch,
} from "./egress-proxy.ts";

function stubDns(answers: Record<string, string[]>): () => void {
  const original = dns.resolve;
  dns.resolve = (hostname: string) => Promise.resolve(answers[hostname] ?? []);
  return () => { dns.resolve = original; };
}

function usingDns(answers: Record<string, string[]>): Disposable {
  return { [Symbol.dispose]: stubDns(answers) };
}

Deno.test("isBlockedIpAddress - blocks loopback, private, link-local and other non-public addresses", () => {
  const blocked = [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "127.255.255.254", "169.254.169.254",
    "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "999.1.1.1", "not-an-address", "",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::127.0.0.1",
    "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::", "2002:c0a8:101::1", "2001:0:1::1",
    "fc00::1", "fd12:3456::1", "fe80::1", "fec0::1", "ff02::1", "1::2::3", "12345::1",
    "::ffff:0:7f00:1", "::ffff:0:10.0.0.1", "64:ff9b:1::7f00:1", "2001:db8::1", "100::1", "4000::1",
    "192.0.2.1", "198.51.100.1", "203.0.113.1",
  ];
  for (const address of blocked) assertEquals(isBlockedIpAddress(address), true, address);
});

Deno.test("isBlockedIpAddress - allows public addresses", () => {
  const allowed = [
    "1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1",
    "192.0.1.1", "192.167.1.1", "198.17.0.1", "198.20.0.1", "223.255.255.255",
    "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1",
  ];
  for (const address of allowed) assertEquals(isBlockedIpAddress(address), false, address);
});

Deno.test("resolvePublicAddress - returns one checked address, or null if any answer is non-public", async () => {
  const restore = stubDns({
    "public.example.com": ["2606:4700:4700::1111", "93.184.216.34"],
    "v6only.example.com": ["2606:4700:4700::1111"],
    "internal.example.com": ["192.168.1.10"],
    "mixed.example.com": ["93.184.216.34", "169.254.169.254"],
  });
  try {
    assertEquals(await resolvePublicAddress("public.example.com"), "93.184.216.34");
    assertEquals(await resolvePublicAddress("v6only.example.com"), "2606:4700:4700::1111");
    assertEquals(await resolvePublicAddress("internal.example.com"), null);
    assertEquals(await resolvePublicAddress("mixed.example.com"), null);
    assertEquals(await resolvePublicAddress("nxdomain.example.com"), null);
    // Literal addresses are checked without a lookup
    assertEquals(await resolvePublicAddress("8.8.8.8"), "8.8.8.8");
    assertEquals(await resolvePublicAddress("127.0.0.1"), null);
    assertEquals(await resolvePublicAddress("::1"), null);
  } finally {
    restore();
  }
});

Deno.test("resolvePublicAddress - a failing lookup is a refusal", async () => {
  const original = dns.resolve;
  dns.resolve = () => Promise.reject(new Error("lookup failed"));
  try {
    assertEquals(await resolvePublicAddress("public.example.com"), null);
  } finally {
    dns.resolve = original;
  }
});

Deno.test("proxiedFfmpegOptions - ffmpeg gets the proxy and no bypass list, not even an inherited one", () => {
  const options = proxiedFfmpegOptions("http://127.0.0.1:1234");
  assertEquals(options.clearEnv, true);
  assertEquals(options.env.http_proxy, "http://127.0.0.1:1234");
  assertEquals(Object.keys(options.env).sort(), ["PATH", "http_proxy"]);
});

// Send one raw request to the proxy and return the status line of its answer
async function askProxy(proxyUrl: string, request: string): Promise<string> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port: Number(new URL(proxyUrl).port) });
  try {
    await conn.write(new TextEncoder().encode(request));
    const buffer = new Uint8Array(1024);
    const read = await conn.read(buffer);
    return new TextDecoder().decode(buffer.subarray(0, read ?? 0)).split("\r\n")[0];
  } finally {
    conn.close();
  }
}

Deno.test("egress gate - refuses internal destinations and never connects to them", async () => {
  // A listener standing in for an internal service: it must see no connection
  const internal = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const internalPort = (internal.addr as Deno.NetAddr).port;
  let internalConnections = 0;
  const accepting = (async () => {
    try {
      for await (const conn of internal) { internalConnections++; conn.close(); }
    } catch { /* closed */ }
  })();

  const restoreDns = stubDns({
    "rebind.example.com": ["127.0.0.1"],
    "mixed.example.com": ["93.184.216.34", "127.0.0.1"],
  });
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  const proxy = startEgressGate();
  try {
    const targets = [
      `127.0.0.1:${internalPort}`,
      `localhost:${internalPort}`,
      `[::1]:${internalPort}`,
      `[::ffff:127.0.0.1]:${internalPort}`,
      `rebind.example.com:${internalPort}`,
      `mixed.example.com:${internalPort}`,
      `nxdomain.example.com:${internalPort}`,
      `169.254.169.254:80`,
      `10.0.0.1:80`,
    ];
    for (const target of targets) {
      assertEquals(
        await askProxy(proxy.url, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
        "HTTP/1.1 403 Forbidden",
        `CONNECT ${target}`,
      );
      assertEquals(
        await askProxy(proxy.url, `GET http://${target}/live.m3u8 HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
        "HTTP/1.1 403 Forbidden",
        `GET ${target}`,
      );
    }
    assertEquals(await askProxy(proxy.url, "GET /not-absolute HTTP/1.1\r\n\r\n"), "HTTP/1.1 400 Bad Request");
    assertEquals(await askProxy(proxy.url, "GET ftp://example.com/ HTTP/1.1\r\n\r\n"), "HTTP/1.1 400 Bad Request");
    assertEquals(await askProxy(proxy.url, "nonsense\r\n\r\n"), "HTTP/1.1 400 Bad Request");
    assertEquals(await askProxy(proxy.url, "GET http://example.com/a b HTTP/1.1\r\n\r\n"), "HTTP/1.1 400 Bad Request");
    assertEquals(await askProxy(proxy.url, "GET http://example.com/ HTTP/2.0\r\n\r\n"), "HTTP/1.1 400 Bad Request");
  } finally {
    await proxy.close();
    restoreDns();
    console.log = log;
    console.error = error;
    internal.close();
    await accepting;
  }
  assertEquals(internalConnections, 0);
});

Deno.test("toFfmpegUrl / fromFfmpegUrl - https is carried as plain http on a marker host and restored exactly", () => {
  const pairs: [string, string][] = [
    ["https://camsecure.co/HLS/a.m3u8?x=1&y=2", "http://camsecure.co.p443.tls.invalid/HLS/a.m3u8?x=1&y=2"],
    ["https://cdn.example.com:8443/live/", "http://cdn.example.com.p8443.tls.invalid/live/"],
    ["https://[2606:4700:4700::1111]/a.ts", "http://v6-2606-4700-4700--1111.p443.tls.invalid/a.ts"],
    ["https://93.184.216.34/a.ts", "http://93.184.216.34.p443.tls.invalid/a.ts"],
  ];
  for (const [real, forFfmpeg] of pairs) {
    assertEquals(toFfmpegUrl(real), forFfmpeg);
    assertEquals(fromFfmpegUrl(forFfmpeg)?.href, real);
  }
  // Plain http passes through unchanged in both directions
  assertEquals(toFfmpegUrl("http://example.com:8080/a.m3u8"), "http://example.com:8080/a.m3u8");
  assertEquals(fromFfmpegUrl("http://example.com:8080/a.m3u8")?.href, "http://example.com:8080/a.m3u8");
  // Relative playlist entries resolve against the marker host and keep it
  assertEquals(
    fromFfmpegUrl(new URL("../seg/1.ts", "http://camsecure.co.p443.tls.invalid/HLS/a.m3u8").href)?.href,
    "https://camsecure.co/seg/1.ts",
  );
  for (const bad of ["file:///etc/passwd", "rtsp://example.com/x", "httpproxy://127.0.0.1:1/x", "not a url", ""]) {
    assertEquals(toFfmpegUrl(bad), null, bad);
  }
  for (const bad of ["https://example.com/", "ftp://example.com/", "http://user:pw@example.com/", "not a url"]) {
    assertEquals(fromFfmpegUrl(bad), null, bad);
  }
});

// The relay checks the target's address before fetching, so the hosts used
// below need answers
const relayTestDns = {
  "camsecure.co": ["93.184.216.34"],
  "example.com": ["93.184.216.34"],
  "internal.example.com": ["10.0.0.5"],
};

// A stand-in for the outside world: records what the relay asked for
function fakeUpstream(respond: (url: URL) => Response): { fetch: UpstreamFetch; requests: { url: string; init: RequestInit }[] } {
  const requests: { url: string; init: RequestInit }[] = [];
  return {
    requests,
    fetch: (url, init) => {
      requests.push({ url: url.href, init });
      return Promise.resolve(respond(url));
    },
  };
}

Deno.test("relay - fetches the real https URL, never follows redirects itself, forwards only safe headers", async () => {
  using _dns = usingDns(relayTestDns);
  const upstream = fakeUpstream(() => new Response("media-bytes", { headers: { "content-type": "video/mp2t", "set-cookie": "a=b" } }));
  const res = await relayRequest(
    new Request("http://camsecure.co.p443.tls.invalid/HLS/seg-1.ts", {
      headers: { range: "bytes=0-", "user-agent": "Lavf", cookie: "secret=1", authorization: "Basic x" },
    }),
    upstream.fetch,
  );
  assertEquals(res.status, 200);
  assertEquals(await res.text(), "media-bytes");
  assertEquals(res.headers.get("content-type"), "video/mp2t");
  assertEquals(res.headers.get("set-cookie"), null);
  assertEquals(upstream.requests.length, 1);
  assertEquals(upstream.requests[0].url, "https://camsecure.co/HLS/seg-1.ts");
  assertEquals(upstream.requests[0].init.redirect, "manual");
  const sent = new Headers(upstream.requests[0].init.headers);
  assertEquals(sent.get("range"), "bytes=0-");
  assertEquals(sent.get("cookie"), null);
  assertEquals(sent.get("authorization"), null);
});

Deno.test("relay - rewrites redirects so the next hop comes back through the relay, and drops unusable ones", async () => {
  const cases: [string, string | null][] = [
    ["https://cdn.example.com/live.m3u8", "http://cdn.example.com.p443.tls.invalid/live.m3u8"],
    ["/other.m3u8", "http://camsecure.co.p443.tls.invalid/other.m3u8"],
    ["http://127.0.0.1:8080/admin", "http://127.0.0.1:8080/admin"], // comes back to the relay; the gate refuses it
    ["file:///etc/passwd", null],
    ["httpproxy://127.0.0.1:8080/x", null],
    ["tcp://127.0.0.1:6379", null],
  ];
  using _dns = usingDns(relayTestDns);
  for (const [location, expected] of cases) {
    const upstream = fakeUpstream(() => new Response(null, { status: 302, headers: { location } }));
    const res = await relayRequest(new Request("http://camsecure.co.p443.tls.invalid/HLS/a.m3u8"), upstream.fetch);
    if (expected === null) {
      assertEquals(res.status, 502, location);
      assertEquals(res.headers.get("location"), null, location);
    } else {
      assertEquals(res.status, 302, location);
      assertEquals(res.headers.get("location"), expected, location);
    }
    assertEquals(upstream.requests.length, 1, "the relay must not follow the redirect itself");
  }
});

Deno.test("relay - rewrites every playlist URL to an absolute one that comes back through the relay", async () => {
  const playlist = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/k1"',
    "#EXTINF:2.0,",
    "https://cdn.example.com:8443/seg-1.ts?token=abc",
    "#EXTINF:2.0,",
    "seg-2.ts",
    "#EXTINF:2.0,",
    "http://plain.example.com/seg-3.ts",
    "#EXTINF:2.0,",
    "httpproxy://127.0.0.1:6379/x.ts",
    "",
  ].join("\n");
  using _dns = usingDns(relayTestDns);
  const upstream = fakeUpstream(() => new Response(playlist, { headers: { "content-type": "application/vnd.apple.mpegurl", "content-length": String(playlist.length) } }));
  const res = await relayRequest(new Request("http://camsecure.co.p443.tls.invalid/HLS/a.m3u8"), upstream.fetch);
  const body = await res.text();
  assertEquals(body.split("\n"), [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD="AES-128",URI="http://keys.example.com.p443.tls.invalid/k1"',
    "#EXTINF:2.0,",
    "http://cdn.example.com.p8443.tls.invalid/seg-1.ts?token=abc",
    "#EXTINF:2.0,",
    "http://camsecure.co.p443.tls.invalid/HLS/seg-2.ts",
    "#EXTINF:2.0,",
    "http://plain.example.com/seg-3.ts",
    "#EXTINF:2.0,",
    "http://refused.invalid/",
    "",
  ]);
  // The upstream length no longer applies to the rewritten body
  assertEquals(res.headers.get("content-length") === String(playlist.length), false);
});

Deno.test("relay - refuses methods other than GET and HEAD, bad targets and internal hosts, without fetching", async () => {
  using _dns = usingDns(relayTestDns);
  const { error } = console;
  console.error = () => {};
  using _quiet = { [Symbol.dispose]: () => { console.error = error; } };
  const upstream = fakeUpstream(() => new Response("x"));
  for (const internal of ["http://127.0.0.1:8080/", "http://internal.example.com/", "http://internal.example.com.p443.tls.invalid/", "http://nxdomain.example.com/", "http://[::1]/"]) {
    assertEquals((await relayRequest(new Request(internal), upstream.fetch)).status, 403, internal);
  }
  assertEquals((await relayRequest(new Request("http://example.com/", { method: "POST", body: "x" }), upstream.fetch)).status, 405);
  assertEquals((await relayRequest(new Request("http://user:pw@example.com/"), upstream.fetch)).status, 400);
  assertEquals(upstream.requests.length, 0);
});

Deno.test("relay - an upstream failure is a 502", async () => {
  using _dns = usingDns(relayTestDns);
  const res = await relayRequest(new Request("http://example.com/a.m3u8"), () => Promise.reject(new Error("refused")));
  assertEquals(res.status, 502);
});

Deno.test("egress proxy - end to end, a request for an internal address is refused and never reaches it", async () => {
  const internal = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const internalPort = (internal.addr as Deno.NetAddr).port;
  let internalConnections = 0;
  const accepting = (async () => {
    try {
      for await (const conn of internal) { internalConnections++; conn.close(); }
    } catch { /* closed */ }
  })();
  const restoreDns = stubDns({ "rebind.example.com": ["127.0.0.1"] });
  const { error, warn } = console;
  console.error = () => {};
  console.warn = () => {};
  // A bypass list in the service's own environment must not let the relay
  // skip the gate for those hosts
  Deno.env.set("NO_PROXY", "127.0.0.1,localhost,rebind.example.com");
  Deno.env.set("no_proxy", "127.0.0.1,localhost,rebind.example.com");
  const proxy = startEgressProxy();
  assertEquals(Deno.env.get("NO_PROXY"), undefined);
  assertEquals(Deno.env.get("no_proxy"), undefined);
  try {
    const targets = [
      `http://127.0.0.1:${internalPort}/live.m3u8`,
      `http://rebind.example.com:${internalPort}/live.m3u8`,
      `http://127.0.0.1.p${internalPort}.tls.invalid/live.m3u8`,
      `http://rebind.example.com.p${internalPort}.tls.invalid/live.m3u8`,
    ];
    for (const target of targets) {
      // Speak to the relay as ffmpeg does: an absolute URL in the request line
      const status = await askProxy(proxy.url, `GET ${target} HTTP/1.1\r\nHost: ${new URL(target).host}\r\nConnection: close\r\n\r\n`);
      assertEquals(status, "HTTP/1.1 403 Forbidden", target);
    }
  } finally {
    await proxy.close();
    restoreDns();
    console.error = error;
    console.warn = warn;
    internal.close();
    await accepting;
  }
  assertEquals(internalConnections, 0);
});

Deno.test("rewritePlaylist - keeps URLs intact, and refuses entries the strict parser cannot read", () => {
  const from = new URL("https://cam.example.com/live/a.m3u8");
  const cases: [string, string][] = [
    // A URL inside a query string belongs to that query string
    ["http://cdn.example.com/p?u=https://cam.example.com/x.ts", "http://cdn.example.com/p?u=https://cam.example.com/x.ts"],
    // Scheme-relative entries keep the playlist's https
    ["//cdn.example.com/s.ts", "http://cdn.example.com.p443.tls.invalid/s.ts"],
    ["/s.ts?a=1", "http://cam.example.com.p443.tls.invalid/s.ts?a=1"],
    ["http://[127.0.0.1:80:x.example]/a.ts", "http://refused.invalid/"],
    ["http://[::ffff:127.0.0.1%lo0]:80/", "http://refused.invalid/"],
    ["tcp://127.0.0.1:80", "http://refused.invalid/"],
    ["file:///etc/passwd", "http://refused.invalid/"],
    ["#EXTINF:2,https://not-a-url-line", "#EXTINF:2,https://not-a-url-line"],
    ['#EXT-X-KEY:METHOD=AES-128,URI="k?a=1,2",IV=0x01', '#EXT-X-KEY:METHOD="AES-128",URI="http://cam.example.com.p443.tls.invalid/live/k?a=1,2",IV="0x01"'],
    // ffmpeg also ends an unquoted value at a space
    ['#EXT-X-MAP:A=x URI="http://[127.0.0.1:80:x]/"', '#EXT-X-MAP:A="x",URI="http://refused.invalid/"'],
    ["#EXT-X-TARGETDURATION:2", "#EXT-X-TARGETDURATION:2"],
    ["#EXT-X-BYTERANGE:100@0", "#EXT-X-BYTERANGE:100@0"],
    ["x".repeat(5000), "http://refused.invalid/"],
    ["#EXT-X-MAP:URI=" + "x".repeat(5000), "#"],
    ["#EXT-X-MAP:URI=init.mp4", '#EXT-X-MAP:URI="http://cam.example.com.p443.tls.invalid/live/init.mp4"'],
    ['#EXT-X-MAP:X="a,URI=",URI="http://[127.0.0.1:80:x]/"', '#EXT-X-MAP:X="a,URI=",URI="http://refused.invalid/"'],
  ];
  for (const [line, expected] of cases) assertEquals(rewritePlaylist(line, from), expected, line);
  // Escaped quotes must not smuggle an unread host through as a URI
  const escaped = rewritePlaylist('#EXT-X-MAP:URI="\\"http://[127.0.0.1:80:x]/"', from);
  assertEquals(/URI="http:\/\/\[/.test(escaped ?? ""), false, String(escaped));
  // Short entries that grow when made absolute are capped in total
  assertEquals(rewritePlaylist("a\n".repeat(100_000), new URL(`https://cam.example.com/${"p".repeat(3000)}/`)), null);
});

const ffmpegInstalled = await new Deno.Command("ffmpeg", { args: ["-version"], stdout: "null", stderr: "null" })
  .output().then((result) => result.success, () => false);

// The protection depends on what ffmpeg itself does with a URL, so this runs
// the real one. Skipped where ffmpeg is not installed.
Deno.test({
  name: "real ffmpeg - no playlist entry makes it connect to an internal address directly",
  ignore: !ffmpegInstalled,
  fn: async () => {
    using _dns = usingDns({ "attacker.example": ["93.184.216.34"] });
    const { error } = console;
    console.error = () => {};
    let direct = 0;
    const internal = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const port = (internal.addr as Deno.NetAddr).port;
    const accepting = (async () => {
      try {
        for await (const conn of internal) { direct++; conn.close(); }
      } catch { /* closed */ }
    })();

    const segment = (url: string) => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${url}\n#EXT-X-ENDLIST\n`;
    const playlists = [
      ...[
        `http://127.0.0.1:${port}/a.ts`,
        `http://localhost.:${port}/a.ts`,
        `http://[127.0.0.1:${port}:x.no-bypass.invalid]/a.ts`,
        `http://[localhost:${port}:x.]/a.ts`,
        `http://[127.0.0.1:${port}:x]/a.ts`,
        `https://127.0.0.1:${port}/a.ts`,
        `httpproxy://127.0.0.1:${port}/a.ts`,
        `tcp://127.0.0.1:${port}`,
      ].map(segment),
      `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="http://[127.0.0.1:${port}:x.]/i.mp4"\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST\n`,
      `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI="http://[127.0.0.1:${port}:x.]/k"\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST\n`,
    ];
    // Nested playlists and renditions, not just segments
    for (const url of [`tcp://127.0.0.1:${port}`, `http://[127.0.0.1:${port}:x.]/v`, `http://127.0.0.1:${port}/v`]) {
      playlists.push(
        `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n${url}\n`,
        `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,URI="${url}"\n#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nb.m3u8\n`,
      );
    }
    let playlist = "";
    let requests = 0;
    const serveUpstream = () => new Response(playlist, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
    // `bare` hands the playlist over unrewritten, so that ffmpeg's own
    // confinement is tested without help from the relay
    const bare = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (request) => {
      requests++;
      return request.url.endsWith(".m3u8") ? serveUpstream() : new Response(null, { status: 403 });
    });
    const relay = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (request) => {
      requests++;
      return relayRequest(request, () => Promise.resolve(serveUpstream()));
    });
    const outDir = await Deno.makeTempDir({ prefix: "webcam-egress-test-" });
    // An inherited bypass list must not reach ffmpeg either
    const inherited = Deno.env.get("no_proxy");
    Deno.env.set("no_proxy", "127.0.0.1,localhost");
    try {
      for (const server of [bare, relay]) {
        for (playlist of playlists) {
          requests = 0;
          await new Deno.Command("ffmpeg", {
            args: buildCaptureFfmpegArgs("http://attacker.example/live.m3u8", `${outDir}/out.ts`),
            ...proxiedFfmpegOptions(`http://127.0.0.1:${server.addr.port}`),
            signal: AbortSignal.timeout(20_000),
            stdout: "null",
            stderr: "null",
          }).output();
          assertEquals(requests > 0, true, "ffmpeg must have fetched the playlist");
          assertEquals(direct, 0, `${server === bare ? "bare" : "relay"}: ${playlist}`);
        }
      }
    } finally {
      if (inherited === undefined) Deno.env.delete("no_proxy");
      else Deno.env.set("no_proxy", inherited);
      console.error = error;
      await Promise.all([bare.shutdown(), relay.shutdown()]);
      internal.close();
      await accepting;
      await Deno.remove(outDir, { recursive: true });
    }
  },
});
