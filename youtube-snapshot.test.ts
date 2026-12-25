import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  canonicalYouTubeUrl,
  cleanupOldSnapshots,
  extractYouTubeVideoId,
  getYouTubeThumbnail,
  handleYouTubeSnapshot,
} from "./youtube-snapshot.ts";

// Run a test against a temporary snapshots directory that is removed afterwards
async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "youtube-snapshot-test-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("extractYouTubeVideoId - watch URL", () => {
  assertEquals(
    extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "dQw4w9WgXcQ",
  );
});

Deno.test("extractYouTubeVideoId - watch URL with extra params", () => {
  assertEquals(
    extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42"),
    "dQw4w9WgXcQ",
  );
});

Deno.test("extractYouTubeVideoId - short URL", () => {
  assertEquals(
    extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ"),
    "dQw4w9WgXcQ",
  );
});

Deno.test("extractYouTubeVideoId - embed URL", () => {
  assertEquals(
    extractYouTubeVideoId("https://www.youtube.com/embed/dQw4w9WgXcQ"),
    "dQw4w9WgXcQ",
  );
});

Deno.test("extractYouTubeVideoId - invalid URL returns null", () => {
  assertEquals(extractYouTubeVideoId("https://example.com"), null);
});

Deno.test("extractYouTubeVideoId - empty string returns null", () => {
  assertEquals(extractYouTubeVideoId(""), null);
});

Deno.test("extractYouTubeVideoId - random text returns null", () => {
  assertEquals(extractYouTubeVideoId("not a url at all"), null);
});

Deno.test("extractYouTubeVideoId - accepts every supported host and URL shape", () => {
  const urls = [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/watch?v=dQw4w9WgXcQ",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://WWW.YouTube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/watch?feature=share&v=dQw4w9WgXcQ#t=1",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1234567890",
    "https://youtu.be/dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?t=42",
    "https://youtu.be/dQw4w9WgXcQ?si=abc#frag",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ?autoplay=1",
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    // No scheme, as accepted before
    "youtu.be/dQw4w9WgXcQ",
    "www.youtube.com/watch?v=dQw4w9WgXcQ",
  ];
  for (const url of urls) {
    assertEquals(extractYouTubeVideoId(url), "dQw4w9WgXcQ", url);
  }
  // Ids may contain "-" and "_", including in first position
  assertEquals(extractYouTubeVideoId("https://youtu.be/-_aB3dE6g_8"), "-_aB3dE6g_8");
});

// Every value the handler must refuse. Shared with the handler tests below.
const rejectedYouTubeUrls = [
  // yt-dlp option injection: starts with "-" and merely contains a YouTube URL
  "--batch-file=/etc/passwd youtu.be/dQw4w9WgXcQ",
  "--exec=id;youtu.be/dQw4w9WgXcQ",
  "-a/etc/passwd#youtube.com/watch?v=dQw4w9WgXcQ",
  "--config-locations=/tmp/x?youtube.com/watch?v=dQw4w9WgXcQ",
  // Non-YouTube hosts that mention YouTube (SSRF through the generic extractor)
  "http://127.0.0.1:1234/v.mp4?youtu.be/dQw4w9WgXcQ",
  "http://169.254.169.254/latest/meta-data/?youtube.com/watch?v=dQw4w9WgXcQ",
  "https://evil.example/youtu.be/dQw4w9WgXcQ",
  "https://evil.example/?u=https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "https://www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
  "https://evilyoutube.com/watch?v=dQw4w9WgXcQ",
  "https://notyoutu.be/dQw4w9WgXcQ",
  "https://youtu.be.evil.example/dQw4w9WgXcQ",
  "https://www.youtube.com@evil.example/watch?v=dQw4w9WgXcQ",
  "https://sub.www.youtube.com/watch?v=dQw4w9WgXcQ",
  // Other schemes
  "file:///etc/passwd?youtu.be/dQw4w9WgXcQ",
  "ftp://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "javascript:alert(1)//youtu.be/dQw4w9WgXcQ",
  // Ids that are not exactly 11 URL-safe characters: markup, traversal, length
  'https://youtu.be/"><img src=x onerror=alert(1)>',
  "https://youtu.be/<script>x</script>",
  "https://youtu.be/a/../../../tmp/pwn",
  "https://youtu.be/..%2F..%2Fpwn",
  "https://www.youtube.com/watch?v=../../../etc/passwd",
  'https://www.youtube.com/watch?v="onerror="alert(1)',
  "https://www.youtube.com/embed/../../etc/passwd",
  "https://youtu.be/dQw4w9WgXc",
  "https://youtu.be/dQw4w9WgXcQQ",
  "https://youtu.be/dQw4w9WgXc%51",
  "https://youtu.be/dQw4w9WgXcQ/extra",
  "https://www.youtube.com/watch?v=dQw4w9WgXc.",
  "https://www.youtube.com/watch?v=",
  "https://www.youtube.com/watch",
  "https://www.youtube.com/",
  "https://youtu.be/",
  // Shapes that were not accepted before and still are not
  "https://www.youtube.com/live/dQw4w9WgXcQ",
  "https://www.youtube.com/shorts/dQw4w9WgXcQ",
  "https://www.youtube.com/v/dQw4w9WgXcQ",
  "https://www.youtube.com/playlist?list=PL1234567890",
  "https://www.youtube-nocookie.com/watch?v=dQw4w9WgXcQ",
];

Deno.test("extractYouTubeVideoId - rejects option injection, foreign hosts and malformed ids", () => {
  for (const url of rejectedYouTubeUrls) {
    assertEquals(extractYouTubeVideoId(url), null, url);
  }
});

Deno.test("canonicalYouTubeUrl - rebuilds the URL from a valid id only", () => {
  assertEquals(canonicalYouTubeUrl("dQw4w9WgXcQ"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  for (const id of ["", "short", "--exec=id;x", "../../../etc", 'a"b<c>d/e.f']) {
    let threw = false;
    try {
      canonicalYouTubeUrl(id);
    } catch {
      threw = true;
    }
    assertEquals(threw, true, id);
  }
});

// Thumbnail fallback tests using fetch and Deno.Command stubs

function stubFetch(responses: Map<string, { ok: boolean; status: number; body: Uint8Array }>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const stub = responses.get(url);
    if (stub) {
      return Promise.resolve(new Response(stub.body as unknown as BodyInit, { status: stub.status }));
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };
  return () => { globalThis.fetch = originalFetch; };
}

// Stub Deno.Command so tests don't require ffmpeg to be installed
function stubDenoCommand() {
  const OriginalCommand = Deno.Command;
  // deno-lint-ignore no-explicit-any
  (Deno as any).Command = class {
    constructor(_cmd: string, _opts?: Deno.CommandOptions) {}
    output(): Promise<Deno.CommandOutput> {
      return Promise.resolve({
        success: true,
        code: 0,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        signal: null,
      });
    }
  };
  // deno-lint-ignore no-explicit-any
  return () => { (Deno as any).Command = OriginalCommand; };
}

// Like stubDenoCommand, but records every command so a test can assert on
// what would have been run (or that nothing would have been)
function recordDenoCommand(): { calls: { cmd: string; args: string[] }[]; restore: () => void } {
  const calls: { cmd: string; args: string[] }[] = [];
  const OriginalCommand = Deno.Command;
  // deno-lint-ignore no-explicit-any
  (Deno as any).Command = class {
    constructor(cmd: string, opts?: Deno.CommandOptions) {
      calls.push({ cmd, args: [...(opts?.args ?? [])] });
    }
    output(): Promise<Deno.CommandOutput> {
      return Promise.resolve({
        success: true,
        code: 0,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        signal: null,
      });
    }
  };
  // deno-lint-ignore no-explicit-any
  return { calls, restore: () => { (Deno as any).Command = OriginalCommand; } };
}

// Record every fetched URL and answer 404
function recordFetch(): { urls: string[]; restore: () => void } {
  const urls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };
  return { urls, restore: () => { globalThis.fetch = originalFetch; } };
}

// Silence the handler's expected error logging for a test that drives a failure
function muteConsole(): () => void {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  return () => { console.log = log; console.error = error; };
}

Deno.test("getYouTubeThumbnail - refuses an id that is not a YouTube video id", async () => {
  const fetched = recordFetch();
  const commands = recordDenoCommand();
  try {
    await withTempDir(async (dir) => {
      for (const id of ["../../../tmp/pwn", '"><img src=x onerror=alert(1)>', "short", "x/../../y1234"]) {
        await assertRejects(() => getYouTubeThumbnail(id, "test-ts", dir), Error, "Invalid YouTube video id");
      }
      const entries: string[] = [];
      for await (const entry of Deno.readDir(dir)) entries.push(entry.name);
      assertEquals(entries, []);
    });
    assertEquals(fetched.urls, []);
    assertEquals(commands.calls, []);
  } finally {
    fetched.restore();
    commands.restore();
  }
});

Deno.test("getYouTubeThumbnail - skips placeholder-sized live/maxres, uses hqdefault", async () => {
  const smallPlaceholder = new Uint8Array(1000); // <5KB placeholder
  const validImage = new Uint8Array(10000);      // >5KB real image
  crypto.getRandomValues(validImage);

  const responses = new Map([
    ["https://img.youtube.com/vi/testid12345/live.jpg", { ok: true, status: 200, body: smallPlaceholder }],
    ["https://img.youtube.com/vi/testid12345/maxresdefault.jpg", { ok: true, status: 200, body: smallPlaceholder }],
    ["https://img.youtube.com/vi/testid12345/hqdefault.jpg", { ok: true, status: 200, body: validImage }],
  ]);

  const restoreFetch = stubFetch(responses);
  const restoreCommand = stubDenoCommand();
  try {
    await withTempDir(async (dir) => {
      const result = await getYouTubeThumbnail("testid12345", "test-timestamp", dir);
      assertEquals(result.jpgFilename, "youtube-testid12345-test-timestamp.jpg");
      assertEquals(result.gifFilename, "youtube-testid12345-test-timestamp.gif");
      assertEquals(await Deno.readFile(join(dir, result.jpgFilename)), validImage);
    });
  } finally {
    restoreFetch();
    restoreCommand();
  }
});

Deno.test("getYouTubeThumbnail - accepts small hqdefault without size check", async () => {
  const smallButValid = new Uint8Array(2000); // <5KB but hqdefault should still be accepted
  crypto.getRandomValues(smallButValid);

  const responses = new Map([
    ["https://img.youtube.com/vi/smallid1234/live.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
    ["https://img.youtube.com/vi/smallid1234/maxresdefault.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
    ["https://img.youtube.com/vi/smallid1234/hqdefault.jpg", { ok: true, status: 200, body: smallButValid }],
  ]);

  const restoreFetch = stubFetch(responses);
  const restoreCommand = stubDenoCommand();
  try {
    await withTempDir(async (dir) => {
      const result = await getYouTubeThumbnail("smallid1234", "test-ts", dir);
      assertEquals(result.jpgFilename, "youtube-smallid1234-test-ts.jpg");
      assertEquals(await Deno.readFile(join(dir, result.jpgFilename)), smallButValid);
    });
  } finally {
    restoreFetch();
    restoreCommand();
  }
});

Deno.test("getYouTubeThumbnail - throws when all thumbnails fail", async () => {
  const responses = new Map([
    ["https://img.youtube.com/vi/failid12345/live.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
    ["https://img.youtube.com/vi/failid12345/maxresdefault.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
    ["https://img.youtube.com/vi/failid12345/hqdefault.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
  ]);

  const restore = stubFetch(responses);
  try {
    await assertRejects(
      () => getYouTubeThumbnail("failid12345", "test-ts", "unused-because-nothing-is-written"),
      Error,
      "Failed to download any valid thumbnail",
    );
  } finally {
    restore();
  }
});

// --- handleYouTubeSnapshot ---
//
// Only requests that are answered before a snapshot is taken are used, so
// nothing here reaches yt-dlp, ffmpeg or the network.

const base = "http://localhost:3000";

Deno.test("handleYouTubeSnapshot - missing url returns 400", async () => {
  const paths = [
    "/youtube-snapshot",
    "/youtube-snapshot?url=",
    "/youtube-snapshot/redirect",
    "/youtube-snapshot/redirect?format=gif",
  ];
  for (const path of paths) {
    const res = await handleYouTubeSnapshot(new Request(`${base}${path}`));
    assertEquals(res.status, 400, path);
    assertEquals(await res.text(), "Missing url parameter", path);
  }
});

Deno.test("handleYouTubeSnapshot - redirect with an invalid format returns 400", async () => {
  const res = await handleYouTubeSnapshot(
    new Request(`${base}/youtube-snapshot/redirect?url=https://youtu.be/dQw4w9WgXcQ&format=png`),
  );
  assertEquals(res.status, 400);
  assertEquals(await res.text(), "Format must be either jpg or gif");
});

Deno.test("handleYouTubeSnapshot - hostile or non-YouTube url returns 400 without starting yt-dlp, ffmpeg or a fetch", async () => {
  const fetched = recordFetch();
  const commands = recordDenoCommand();
  try {
    await withTempDir(async (dir) => {
      for (const videoUrl of rejectedYouTubeUrls) {
        for (const route of ["/youtube-snapshot", "/youtube-snapshot/redirect"]) {
          const res = await handleYouTubeSnapshot(
            new Request(`${base}${route}?url=${encodeURIComponent(videoUrl)}`),
            dir,
          );
          assertEquals(res.status, 400, `${route} ${videoUrl}`);
          assertEquals(await res.text(), "Invalid YouTube URL", `${route} ${videoUrl}`);
        }
      }
      const entries: string[] = [];
      for await (const entry of Deno.readDir(dir)) entries.push(entry.name);
      assertEquals(entries, []);
    });
    assertEquals(commands.calls, []);
    assertEquals(fetched.urls, []);
  } finally {
    fetched.restore();
    commands.restore();
  }
});

Deno.test("handleYouTubeSnapshot - yt-dlp is given only a canonical URL rebuilt from the id, after --", async () => {
  // Deno.Command is stubbed and writes no file, so the download "fails" and the
  // thumbnail fallback runs against a stubbed fetch that answers 404: the
  // request ends in a 500 without anything real having been run or fetched.
  const fetched = recordFetch();
  const commands = recordDenoCommand();
  const unmute = muteConsole();
  try {
    await withTempDir(async (dir) => {
      const inputs = [
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42&list=--exec=id",
        "https://youtu.be/dQw4w9WgXcQ?si=--batch-file=/etc/passwd",
        "https://www.youtube.com/embed/dQw4w9WgXcQ",
        "youtu.be/dQw4w9WgXcQ",
      ];
      for (const videoUrl of inputs) {
        commands.calls.length = 0;
        fetched.urls.length = 0;
        const res = await handleYouTubeSnapshot(
          new Request(`${base}/youtube-snapshot?url=${encodeURIComponent(videoUrl)}`),
          dir,
        );
        assertEquals(res.status, 500, videoUrl);
        assertEquals(await res.json(), { error: "All snapshot methods failed" }, videoUrl);

        assertEquals(commands.calls.length, 1, videoUrl);
        const { cmd, args } = commands.calls[0];
        assertEquals(cmd, "yt-dlp", videoUrl);
        assertEquals(args.slice(-2), ["--", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"], videoUrl);
        // Nothing from the caller's string is passed through
        assertEquals(args.some((arg) => arg.includes("exec") || arg.includes("batch")), false, videoUrl);
        assertEquals(args.indexOf("--"), args.length - 2, videoUrl);

        assertEquals(fetched.urls, [
          "https://img.youtube.com/vi/dQw4w9WgXcQ/live.jpg",
          "https://img.youtube.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
          "https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        ], videoUrl);
      }
    });
  } finally {
    unmute();
    fetched.restore();
    commands.restore();
  }
});

Deno.test("handleYouTubeSnapshot - unknown image returns 404", async () => {
  await withTempDir(async (dir) => {
    for (const path of ["/youtube-snapshot/images/nonexistent.jpg", "/youtube-snapshot/images/"]) {
      const res = await handleYouTubeSnapshot(new Request(`${base}${path}`), dir);
      assertEquals(res.status, 404, path);
      assertEquals(await res.text(), "Image not found", path);
    }
  });
});

Deno.test("handleYouTubeSnapshot - serves JPG and GIF with the right Content-Type", async () => {
  await withTempDir(async (dir) => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const gif = new TextEncoder().encode("GIF89a");
    await Deno.writeFile(join(dir, "youtube-test.jpg"), jpeg);
    await Deno.writeFile(join(dir, "youtube-test.gif"), gif);

    const jpgRes = await handleYouTubeSnapshot(new Request(`${base}/youtube-snapshot/images/youtube-test.jpg`), dir);
    assertEquals(jpgRes.status, 200);
    assertEquals(jpgRes.headers.get("Content-Type"), "image/jpeg");
    assertEquals(new Uint8Array(await jpgRes.arrayBuffer()), jpeg);

    const gifRes = await handleYouTubeSnapshot(new Request(`${base}/youtube-snapshot/images/youtube-test.gif`), dir);
    assertEquals(gifRes.status, 200);
    assertEquals(gifRes.headers.get("Content-Type"), "image/gif");
    assertEquals(new Uint8Array(await gifRes.arrayBuffer()), gif);
  });
});

Deno.test("handleYouTubeSnapshot - images route cannot read files outside the snapshots directory", async () => {
  await withTempDir(async (parent) => {
    const dir = join(parent, "youtube-snapshots");
    await Deno.mkdir(dir);
    await Deno.writeTextFile(join(parent, "secret.txt"), "TOP-SECRET");

    const paths = [
      "/youtube-snapshot/images/../secret.txt",
      "/youtube-snapshot/images/%2e%2e/secret.txt",
      "/youtube-snapshot/images/..%2Fsecret.txt",
      "/youtube-snapshot/images/..%5Csecret.txt",
      "/youtube-snapshot/images/..\\secret.txt",
      "/youtube-snapshot/images//../../secret.txt",
      `/youtube-snapshot/images/${join(parent, "secret.txt")}`,
      `/youtube-snapshot/images/${encodeURIComponent(join(parent, "secret.txt"))}`,
    ];
    for (const path of paths) {
      const res = await handleYouTubeSnapshot(new Request(`${base}${path}`), dir);
      const body = await res.text();
      assertEquals(body.includes("TOP-SECRET"), false, path);
    }
  });
});

Deno.test("handleYouTubeSnapshot - /youtube-snapshot/ returns the plain-text index", async () => {
  const res = await handleYouTubeSnapshot(new Request(`${base}/youtube-snapshot/`));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Content-Type"), "text/plain");
  assertStringIncludes(await res.text(), "YouTube Snapshot Service");
});

Deno.test("handleYouTubeSnapshot - unknown sub-path returns 404", async () => {
  for (const path of ["/youtube-snapshot/nope", "/youtube-snapshot/redirect/extra", "/youtube-snapshots"]) {
    const res = await handleYouTubeSnapshot(new Request(`${base}${path}`));
    assertEquals(res.status, 404, path);
    assertEquals(await res.text(), "Not found", path);
  }
});

// --- cleanupOldSnapshots, against a temporary directory only ---

Deno.test("cleanupOldSnapshots - keeps the newest 100 youtube files and nothing else is touched", async () => {
  await withTempDir(async (dir) => {
    const names: string[] = [];
    for (let i = 0; i < 105; i++) {
      names.push(`youtube-vid-2026-01-01T00-00-00-${String(i).padStart(3, "0")}Z.jpg`);
    }
    for (const name of names) await Deno.writeFile(join(dir, name), new Uint8Array());
    await Deno.writeFile(join(dir, "temp_segment-0000.mp4"), new Uint8Array());
    await Deno.writeFile(join(dir, "aaa-unrelated.txt"), new Uint8Array());

    await cleanupOldSnapshots(dir);

    const remaining: string[] = [];
    for await (const entry of Deno.readDir(dir)) remaining.push(entry.name);
    remaining.sort();
    // The five oldest (lowest-sorting) snapshots are removed
    assertEquals(remaining, ["aaa-unrelated.txt", "temp_segment-0000.mp4", ...names.slice(5)].sort());
  });
});
