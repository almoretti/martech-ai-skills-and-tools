// One GET for the page under test, sent from here and not by the browser. Redirects are the caller's to judge. Names that
// lead to a private address are refused in the very lookup the connection uses.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { promisify } from "node:util";
import zlib from "node:zlib";

const TIMEOUT = 30_000;
const MAX_SIZE = 30_000_000;

// Two lists: in one, the IPv6 form of IPv4 addresses would close all of IPv4.
const closedTo = (type, ranges) => {
  const list = new BlockList();
  for (const [net, bits] of ranges.map((r) => r.split("/"))) list.addSubnet(net, Number(bits), type);
  return (ip) => list.check(ip, type);
};
const closed4 = closedTo("ipv4", ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "168.63.129.16/32", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/3"]);
const closed6 = closedTo("ipv6", ["::/96", "::ffff:0:0/96", "::ffff:0:0:0/96", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8"]);
export const isPrivate = (ip) => (isIP(ip) === 6 ? closed6(ip) : closed4(ip));

const problem = (code, message) => Object.assign(new Error(message), { code });
const PRIVATE = () => problem("PRIVATE_ADDRESS", "a private address, and not the one given");

// The address the user gave, when its host is a private one now: the only one that may be, at the addresses it has now.
export async function privateAddress(url) {
  const { origin, hostname } = new URL(url);
  const addresses = await new Promise((resolve) => dns.lookup(hostname.replace(/^\[|\]$/g, ""), { all: true }, (err, found) => resolve(err ? [] : found)));
  return addresses.some((a) => isPrivate(a.address)) ? { origin, addresses } : undefined;
}
const pinnedTo = (addresses) => (_host, options, callback) => (options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family));

function publicOnly(host, options, callback) {
  dns.lookup(host, options, (err, address, family) => {
    if (err) return callback(err);
    const found = Array.isArray(address) ? address.map((a) => a.address) : [address];
    return found.some(isPrivate) ? callback(PRIVATE()) : callback(null, address, family);
  });
}

const DECODERS = { gzip: promisify(zlib.gunzip), "x-gzip": promisify(zlib.gunzip), deflate: promisify(zlib.inflate), br: promisify(zlib.brotliDecompress) };

// `open`: what privateAddress() gave for the address the user typed.
export async function fetchWeb(url, { headers = {}, open } = {}) {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const free = u.origin === open?.origin;
  if (!free && isIP(host) && isPrivate(host)) throw PRIVATE();
  const { status, headers: got, raw } = await new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? https : http).get(u, { agent: false, headers: { ...headers, "accept-encoding": "gzip, deflate, br" }, signal: AbortSignal.timeout(TIMEOUT), lookup: free ? pinnedTo(open.addresses) : publicOnly }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_SIZE) req.destroy(problem("TOO_LARGE", "the file is too large"));
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
  });
  const decode = raw.length && DECODERS[got["content-encoding"]?.toLowerCase()];
  return { status, headers: got, body: decode ? await decode(raw, { maxOutputLength: MAX_SIZE }) : raw };
}
