// Which requests we answer at all. Anything else gets "Not found".

// Every address we have looks like this. Cloudflare and our code could read
// anything else differently: capitals, "%61dmin", two slashes, or one at the end.
export const onlyPlain = (request) => /^\/([a-z0-9._-]+(\/[a-z0-9._-]+)*)?$/.test(new URL(request.url).pathname);

// For running on one computer. It's what's used if nothing else is given, so
// forgetting one on a real site closes the whole site.
export const onlyThisComputer = (request) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(request.headers.get("host") ?? "");
