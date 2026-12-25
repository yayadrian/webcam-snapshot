// Outbound address checks for the webcam routes, and the local proxy that
// enforces them on every connection made while ffmpeg reads a stream.
//
// Checking the hostname in the request is not enough on its own: a public
// name can resolve to an internal address, an HTTP redirect can point at one,
// and a playlist can list segments on one. So ffmpeg is never allowed to reach
// the network itself. It is limited to plain HTTP and given a proxy, and that
// proxy does the fetching in two layers:
//
//   ffmpeg --plain http--> relay --fetch (TLS here)--> gate --> the internet
//
// - The gate resolves each destination itself, refuses non-public addresses,
//   and connects to the exact address it checked (so a second DNS answer
//   cannot differ from the checked one).
// - The relay is what ffmpeg talks to. It fetches each URL through the gate,
//   never follows redirects itself, and hands the response back. https URLs
//   are presented to ffmpeg as http URLs on a marker host (see toFfmpegUrl),
//   because ffmpeg is not allowed to open TLS or proxy tunnels of its own.
//
// Anything ffmpeg is told to open that is not plain HTTP fails inside ffmpeg;
// anything that is plain HTTP arrives at the relay and is checked by the gate.

// Loopback, private, link-local and other non-public IPv4 ranges
function isBlockedIPv4(a: number, b: number, c: number): boolean {
    return a === 0 ||                          // 0.0.0.0/8 "this host"
        a === 10 ||                            // 10.0.0.0/8 private
        (a === 100 && b >= 64 && b <= 127) ||  // 100.64.0.0/10 carrier-grade NAT
        a === 127 ||                           // 127.0.0.0/8 loopback
        (a === 169 && b === 254) ||            // 169.254.0.0/16 link-local, cloud metadata
        (a === 172 && b >= 16 && b <= 31) ||   // 172.16.0.0/12 private
        (a === 192 && b === 0 && c === 0) ||   // 192.0.0.0/24 IETF protocol assignments
        (a === 192 && b === 0 && c === 2) ||   // 192.0.2.0/24 documentation
        (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 documentation
        (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 documentation
        (a === 192 && b === 168) ||            // 192.168.0.0/16 private
        (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
        a >= 224;                              // multicast, reserved, broadcast
}

// Expand a serialised IPv6 address into its eight 16-bit groups
function parseIPv6Groups(address: string): number[] | null {
    // A trailing dotted quad (::ffff:1.2.3.4) becomes two hex groups
    const dotted = address.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (dotted) {
        const [a, b, c, d] = dotted.slice(2).map(Number);
        if ([a, b, c, d].some((n) => n > 255)) return null;
        address = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const halves = address.split("::");
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const missing = 8 - head.length - tail.length;
    if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
    const groups = [...head, ...new Array(halves.length === 2 ? missing : 0).fill("0"), ...tail]
        .map((group) => /^[0-9a-f]{1,4}$/i.test(group) ? parseInt(group, 16) : NaN);
    return groups.some(Number.isNaN) ? null : groups;
}

function isBlockedIPv6(address: string): boolean {
    const g = parseIPv6Groups(address);
    if (!g) return true; // not understood: refuse
    const embedded = (hi: number, lo: number) => isBlockedIPv4(hi >> 8, hi & 0xff, lo >> 8);
    // Forms that carry an IPv4 address are judged by that address
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) {
        return embedded(g[6], g[7]); // ::, ::1, IPv4-compatible ::a.b.c.d, IPv4-mapped ::ffff:a.b.c.d
    }
    if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) {
        return embedded(g[6], g[7]); // IPv4-translated ::ffff:0:a.b.c.d
    }
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
        return embedded(g[6], g[7]); // NAT64 64:ff9b::/96
    }
    if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4

    // Otherwise only global unicast (2000::/3) is public. That leaves out
    // unique local, link-local, site-local, multicast and unassigned space.
    if ((g[0] & 0xe000) !== 0x2000) return true;
    if (g[0] === 0x2001 && g[1] === 0) return true;      // Teredo
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
    return false;
}

const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Is this a literal IP address (IPv4 dotted quad, or IPv6 without brackets)? */
export function isIpLiteral(host: string): boolean {
    return IPV4_LITERAL.test(host) || host.includes(":");
}

/**
 * True when a literal IP address must not be connected to: loopback, private,
 * link-local, multicast and similar ranges. Anything not understood is blocked.
 */
export function isBlockedIpAddress(address: string): boolean {
    const ipv4 = address.match(IPV4_LITERAL);
    if (ipv4) {
        const [a, b, c, d] = ipv4.slice(1).map(Number);
        if ([a, b, c, d].some((n) => n > 255)) return true;
        return isBlockedIPv4(a, b, c);
    }
    if (address.includes(":")) return isBlockedIPv6(address);
    return true;
}

// DNS lookups go through this object so tests can replace them.
export const dns = {
    async resolve(hostname: string): Promise<string[]> {
        const lookups = await Promise.allSettled([
            Deno.resolveDns(hostname, "A"),
            Deno.resolveDns(hostname, "AAAA"),
        ]);
        return lookups.flatMap((lookup) => lookup.status === "fulfilled" ? lookup.value : []);
    },
};

/**
 * Resolve a host (a name, or a literal address without brackets) to the single
 * address to connect to. Returns null when it does not resolve, or when ANY of
 * its addresses is non-public.
 */
export async function resolvePublicAddress(host: string): Promise<string | null> {
    if (isIpLiteral(host)) return isBlockedIpAddress(host) ? null : host;
    let addresses: string[];
    try {
        addresses = await dns.resolve(host);
    } catch {
        return null;
    }
    if (addresses.length === 0 || addresses.some(isBlockedIpAddress)) return null;
    return addresses.find((address) => IPV4_LITERAL.test(address)) ?? addresses[0];
}

const MAX_REQUEST_HEAD_BYTES = 16 * 1024;
const encoder = new TextEncoder();

function indexOfHeadEnd(bytes: Uint8Array, length: number): number {
    for (let i = 0; i + 3 < length; i++) {
        if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
    }
    return -1;
}

async function refuse(conn: Deno.Conn, status: string): Promise<void> {
    try {
        await conn.write(encoder.encode(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`));
    } catch { /* client already gone */ }
}

async function writeAll(conn: Deno.Conn, bytes: Uint8Array): Promise<void> {
    let written = 0;
    while (written < bytes.length) written += await conn.write(bytes.subarray(written));
}

async function handleProxyConnection(client: Deno.Conn): Promise<void> {
    let upstream: Deno.Conn | undefined;
    try {
        // Read the request head
        const buffer = new Uint8Array(MAX_REQUEST_HEAD_BYTES);
        let length = 0;
        let headEnd = -1;
        while (headEnd < 0) {
            if (length === buffer.length) return await refuse(client, "431 Request Header Fields Too Large");
            const read = await client.read(buffer.subarray(length));
            if (read === null) return;
            length += read;
            headEnd = indexOfHeadEnd(buffer, length);
        }
        const [requestLine, ...headerLines] = new TextDecoder().decode(buffer.subarray(0, headEnd)).split("\r\n");
        const remainder = buffer.subarray(headEnd + 4, length);
        const requestParts = requestLine.split(" ");
        if (requestParts.length !== 3) return await refuse(client, "400 Bad Request");
        const [method, target, version] = requestParts;
        if (!method || !target || !/^HTTP\/1\.[01]$/.test(version)) return await refuse(client, "400 Bad Request");

        // Work out where the request wants to go
        const isConnect = method.toUpperCase() === "CONNECT";
        let destination: URL;
        try {
            destination = new URL(isConnect ? `https://${target}` : target);
        } catch {
            return await refuse(client, "400 Bad Request");
        }
        if (!isConnect && destination.protocol !== "http:") return await refuse(client, "400 Bad Request");
        const host = destination.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
        const port = Number(destination.port) || (isConnect ? 443 : 80);

        // Resolve, check, and connect to the address that was checked
        const address = await resolvePublicAddress(host);
        if (!address) {
            console.error(`Egress proxy refused ${host}:${port}`);
            return await refuse(client, "403 Forbidden");
        }
        try {
            upstream = await Deno.connect({ hostname: address, port });
        } catch {
            return await refuse(client, "502 Bad Gateway");
        }

        if (isConnect) {
            await writeAll(client, encoder.encode("HTTP/1.1 200 Connection established\r\n\r\n"));
        } else {
            // One request per connection: any later request on this connection
            // could name a different host, so the upstream is told to close.
            const headers = headerLines.filter((line) => !/^(proxy-[a-z-]+|connection|keep-alive)\s*:/i.test(line));
            const head = [
                `${method} ${destination.pathname}${destination.search} ${version}`,
                ...headers,
                "Connection: close",
            ].join("\r\n") + "\r\n\r\n";
            await writeAll(upstream, encoder.encode(head));
        }
        if (remainder.length > 0) await writeAll(upstream, remainder);

        await Promise.allSettled([
            client.readable.pipeTo(upstream.writable),
            upstream.readable.pipeTo(client.writable),
        ]);
    } catch {
        // A dropped connection on either side ends the tunnel
    } finally {
        try { client.close(); } catch { /* already closed */ }
        try { upstream?.close(); } catch { /* already closed */ }
    }
}

/** Start the gate on a loopback port chosen by the OS. */
export function startEgressGate(): EgressProxy {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const connections = new Set<Promise<void>>();
    const accepting = (async () => {
        try {
            for await (const conn of listener) {
                const done = handleProxyConnection(conn).finally(() => connections.delete(done));
                connections.add(done);
            }
        } catch { /* listener closed */ }
    })();
    const { port } = listener.addr as Deno.NetAddr;
    return {
        url: `http://127.0.0.1:${port}`,
        async close() {
            try { listener.close(); } catch { /* already closed */ }
            await accepting;
            await Promise.allSettled([...connections]);
        },
    };
}

// --- The relay ffmpeg talks to ---

// https://host:port/path is shown to ffmpeg as http://<host>.p<port>.tls.invalid/path.
// The marker lives in the host so that relative playlist entries keep it.
const TLS_MARKER = /^(.+)\.p(\d{1,5})\.tls\.invalid$/;
const IPV6_MARKER = /^v6-[0-9a-f-]+$/;

/**
 * Rewrite an http(s) URL into the plain-http form ffmpeg is given. Returns
 * null for anything that is not http(s).
 */
export function toFfmpegUrl(value: string): string | null {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol === "http:") return url.href;
    if (url.protocol !== "https:") return null;
    const host = url.hostname.startsWith("[")
        ? `v6-${url.hostname.slice(1, -1).replaceAll(":", "-")}`
        : url.hostname.replace(/\.$/, "");
    if (!host) return null;
    const authority = `${host}.p${url.port || "443"}.tls.invalid`;
    return `http://${authority}${url.pathname}${url.search}`;
}

/** Undo toFfmpegUrl: the real URL the relay should fetch for a request from ffmpeg. */
export function fromFfmpegUrl(value: string): URL | null {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol !== "http:" || url.username || url.password) return null;
    const marked = url.hostname.match(TLS_MARKER);
    if (!marked) return url;
    const host = IPV6_MARKER.test(marked[1]) ? `[${marked[1].slice(3).replaceAll("-", ":")}]` : marked[1];
    try {
        return new URL(`https://${host}:${marked[2]}${url.pathname}${url.search}`);
    } catch {
        return null;
    }
}

const MAX_PLAYLIST_BYTES = 1024 * 1024;
// How long an upstream may take to answer, and to finish sending a playlist.
// Media bodies are not timed here: ffmpeg's own I/O timeout ends those.
const UPSTREAM_TIMEOUT_MS = 30_000;
const PLAYLIST_MAGIC = encoder.encode("#EXTM3U");
const REQUEST_HEADERS_FORWARDED = ["range", "user-agent", "accept"];
const RESPONSE_HEADERS_FORWARDED = ["content-type", "content-range", "accept-ranges"];

// Stands in for a playlist entry that is not a usable http(s) URL. It never
// resolves, so asking for it is refused.
const REFUSED_URL = "http://refused.invalid/";

// Longer lines than this are not real playlist entries (ffmpeg's own limit is
// 4096 bytes), and entries grow when made absolute, so the output is capped too.
const MAX_PLAYLIST_LINE_LENGTH = 4096;
const MAX_REWRITTEN_PLAYLIST_LENGTH = 16 * 1024 * 1024;

/**
 * Rewrite the URI attributes of a playlist tag. This reads attributes by the
 * same rules as ffmpeg (separated by commas or spaces, value either quoted or
 * running to the next separator) and writes them out again in one plain form,
 * so that ffmpeg cannot see an attribute that was missed here.
 */
function rewriteTagUris(line: string, rewrite: (value: string) => string): string {
    const isSeparator = (char: string) => char === "," || /\s/.test(char);
    const start = line.indexOf(":") + 1;
    const attributes: string[] = [];
    let at = start;
    while (at < line.length) {
        while (at < line.length && isSeparator(line[at])) at++;
        const equals = line.indexOf("=", at);
        if (equals < 0) break;
        const name = line.slice(at, equals);
        at = equals + 1;
        let end = at;
        let value: string;
        if (line[at] === '"') {
            end = line.indexOf('"', at + 1);
            if (end < 0) end = line.length;
            value = line.slice(at + 1, end);
            at = end + 1;
        } else {
            while (end < line.length && !isSeparator(line[end])) end++;
            value = line.slice(at, end).replaceAll('"', "");
            at = end;
        }
        attributes.push(`${name}="${name === "URI" ? rewrite(value) : value}"`);
    }
    return line.slice(0, start) + attributes.join(",");
}

/**
 * Rewrite every URL in a playlist to an absolute one in the form ffmpeg is
 * given. Needed for https entries, and a second line of defence: ffmpeg's own
 * URL parsing is loose, so it is shown URLs that the strict parser here has
 * read and written out again. The first line is proxiedFfmpegOptions and the
 * protocol whitelist, which also cover a playlist this never gets to see.
 * Returns null when the result would be unreasonably large.
 */
export function rewritePlaylist(text: string, playlistUrl: URL): string | null {
    const rewrite = (value: string): string => {
        try {
            return toFfmpegUrl(new URL(value, playlistUrl).href) ?? REFUSED_URL;
        } catch {
            return REFUSED_URL;
        }
    };
    const lines: string[] = [];
    let length = 0;
    // Split wherever ffmpeg ends a line
    for (let line of text.split(/\r\n|[\r\n\0]/)) {
        const isTag = line.startsWith("#");
        if (line.length > MAX_PLAYLIST_LINE_LENGTH) {
            line = isTag ? "#" : REFUSED_URL;
        } else if (isTag) {
            // ffmpeg treats a backslash as an escape inside quotes; no valid
            // URL contains one
            const plain = line.replaceAll("\\", "");
            if (plain.startsWith("#EXT-X-") && plain.includes("URI=")) line = rewriteTagUris(plain, rewrite);
        } else if (line !== "") {
            line = rewrite(line);
        }
        length += line.length + 1;
        if (length > MAX_REWRITTEN_PLAYLIST_LENGTH) return null;
        lines.push(line);
    }
    return lines.join("\n");
}

/** How the relay reaches the outside world; replaced in tests. */
export type UpstreamFetch = (url: URL, init: RequestInit) => Promise<Response>;

/** Answer one request from ffmpeg by fetching the real URL upstream. */
export async function relayRequest(request: Request, upstreamFetch: UpstreamFetch): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405 });
    }
    const target = fromFfmpegUrl(request.url);
    if (!target) return new Response(null, { status: 400 });

    // The gate checks the address it connects to. Checking here as well means
    // the relay refuses by itself, whatever route the fetch below takes.
    const targetHost = target.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (await resolvePublicAddress(targetHost) === null) {
        console.error(`Egress proxy refused ${target.host}`);
        return new Response(null, { status: 403 });
    }

    const headers = new Headers({ "accept-encoding": "identity" });
    for (const name of REQUEST_HEADERS_FORWARDED) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
    }

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), UPSTREAM_TIMEOUT_MS);
    let upstream: Response;
    try {
        upstream = await upstreamFetch(target, {
            method: request.method,
            headers,
            redirect: "manual", // ffmpeg follows redirects, so each hop comes back here
            signal: deadline.signal,
        });
    } catch {
        clearTimeout(timer);
        return new Response(null, { status: 502 });
    }

    const out = new Headers();
    for (const name of RESPONSE_HEADERS_FORWARDED) {
        const value = upstream.headers.get(name);
        if (value !== null) out.set(name, value);
    }
    const location = upstream.headers.get("location");
    if (location !== null) {
        let rewritten: string | null = null;
        try {
            rewritten = toFfmpegUrl(new URL(location, target).href);
        } catch { /* unusable Location */ }
        if (!rewritten) {
            clearTimeout(timer);
            await upstream.body?.cancel();
            return new Response(null, { status: 502 });
        }
        out.set("location", rewritten);
    }
    const encoded = upstream.headers.has("content-encoding");
    const length = upstream.headers.get("content-length");
    if (!upstream.body || request.method === "HEAD") {
        clearTimeout(timer);
        if (length !== null && !encoded) out.set("content-length", length);
        await upstream.body?.cancel();
        return new Response(null, { status: upstream.status, headers: out });
    }

    // Look at the start of the body to tell a playlist from media
    const reader = upstream.body.getReader();
    const chunks: Uint8Array[] = [];
    let buffered = 0;
    let ended = false;
    const readMore = async () => {
        const { done, value } = await reader.read();
        if (done) ended = true;
        else { chunks.push(value); buffered += value.length; }
    };
    const startsWithMagic = () => {
        const head = new Uint8Array(PLAYLIST_MAGIC.length);
        let offset = 0;
        for (const chunk of chunks) {
            const part = chunk.subarray(0, head.length - offset);
            head.set(part, offset);
            offset += part.length;
            if (offset === head.length) break;
        }
        return offset === head.length && head.every((byte, i) => byte === PLAYLIST_MAGIC[i]);
    };
    try {
        while (!ended && buffered < PLAYLIST_MAGIC.length) await readMore();

        if (startsWithMagic()) {
            while (!ended) {
                if (buffered > MAX_PLAYLIST_BYTES) {
                    await reader.cancel();
                    return new Response(null, { status: 502 });
                }
                await readMore();
            }
            const text = await new Blob(chunks as BlobPart[]).text();
            // The whole, rewritten playlist: upstream's range no longer applies
            out.delete("content-range");
            out.delete("accept-ranges");
            const status = upstream.status === 206 ? 200 : upstream.status;
            const rewritten = rewritePlaylist(text, target);
            if (rewritten === null) return new Response(null, { status: 502 });
            return new Response(rewritten, { status, headers: out });
        }
    } catch {
        return new Response(null, { status: 502 });
    } finally {
        clearTimeout(timer);
    }

    if (length !== null && !encoded) out.set("content-length", length);
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            const next = chunks.shift();
            if (next) return controller.enqueue(next);
            if (ended) return controller.close();
            try {
                const { done, value } = await reader.read();
                if (done) controller.close();
                else controller.enqueue(value);
            } catch (error) {
                controller.error(error);
            }
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
    return new Response(body, { status: upstream.status, headers: out });
}

export interface EgressProxy {
    /** e.g. http://127.0.0.1:41234 */
    url: string;
    close(): Promise<void>;
}

/**
 * Start the proxy ffmpeg is pointed at: the relay, fetching through its own
 * gate. Both listen on loopback ports chosen by the OS.
 */
export function startEgressProxy(): EgressProxy {
    // The relay's HTTP client would skip the gate for any host listed in
    // NO_PROXY, so that setting must not apply to this process.
    for (const name of ["NO_PROXY", "no_proxy"]) {
        if (Deno.env.get(name) !== undefined) {
            console.warn(`Ignoring ${name}: outbound stream requests always go through the egress gate`);
            Deno.env.delete(name);
        }
    }
    const gate = startEgressGate();
    const client = Deno.createHttpClient({ proxy: { url: gate.url } });
    const server = Deno.serve(
        { hostname: "127.0.0.1", port: 0, onListen: () => {} },
        (request) => relayRequest(request, (url, init) => fetch(url, { ...init, client })),
    );
    return {
        url: `http://127.0.0.1:${server.addr.port}`,
        async close() {
            await server.shutdown();
            client.close();
            await gate.close();
        },
    };
}

let sharedProxy: EgressProxy | undefined;

/** The process-wide proxy, started on first use. */
export function getEgressProxy(): EgressProxy {
    sharedProxy ??= startEgressProxy();
    return sharedProxy;
}

/** Stop the process-wide proxy (used by tests). */
export async function stopEgressProxy(): Promise<void> {
    const proxy = sharedProxy;
    sharedProxy = undefined;
    await proxy?.close();
}

/**
 * Process options for the ffmpeg run that reads from the network, so that its
 * HTTP requests go to the relay. The environment is replaced, not extended:
 * ffmpeg matches `no_proxy` loosely enough that a crafted host can satisfy any
 * value (even an empty one) and be connected to directly, so the variable must
 * be absent, including one inherited from the service.
 */
export function proxiedFfmpegOptions(proxyUrl: string): { clearEnv: true; env: Record<string, string> } {
    return { clearEnv: true, env: { PATH: Deno.env.get("PATH") ?? "", http_proxy: proxyUrl } };
}
