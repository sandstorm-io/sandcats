// Compare the DNS answers of two servers for a list of queries. Used before cutover to check
// the new server against the old one.
//
// Usage: node tools/compare-dns.ts --old HOST[:PORT] --new HOST[:PORT] --queries FILE
//
// FILE has one query per line: "<name> <TAB or space> <type>", where type is a name (A, TXT)
// or a number. Lines whose name contains characters outside [A-Za-z0-9._*-] are skipped.
// Compared: response code, the AA flag, the set of answer records, and whether the authority
// section carries an SOA. TTLs and the SOA serial are ignored.

import dgram from "node:dgram";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import dnsPacket from "dns-packet";

const TYPE_NAMES: Record<number, string> = {
  1: "A", 2: "NS", 5: "CNAME", 6: "SOA", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV",
  43: "DS", 48: "DNSKEY", 64: "SVCB", 65: "HTTPS", 99: "SPF", 255: "ANY", 257: "CAA",
};

interface Server { host: string; port: number; }

function parseServer(text: string): Server {
  const [host, port] = text.split(":");
  return { host: host!, port: port ? Number(port) : 53 };
}

function ask(server: Server, name: string, type: string, attempt = 0): Promise<string> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    const id = Math.floor(Math.random() * 65536);
    const query = dnsPacket.encode({
      type: "query", id, flags: 0,
      questions: [{ type: type as "A", name }],
      additionals: [{ type: "OPT", name: ".", udpPayloadSize: 1232 } as never],
    });
    const timer = setTimeout(() => {
      socket.close();
      resolve(attempt < 2 ? ask(server, name, type, attempt + 1) : "TIMEOUT");
    }, 3000);
    socket.on("message", (message) => {
      clearTimeout(timer);
      socket.close();
      try {
        const response = dnsPacket.decode(message) as unknown as dnsPacket.Packet & {
          rcode: string;
          flag_aa: boolean;
          flag_tc: boolean;
        };
        const answers = (response.answers ?? [])
          .map((a) => `${a.type} ${JSON.stringify("data" in a ? a.data : null, (_k, v) =>
            v && v.type === "Buffer" ? Buffer.from(v.data).toString() : v)}`)
          .sort();
        const soa = (response.authorities ?? []).some((a) => a.type === "SOA");
        resolve(
          `${response.rcode} aa=${response.flag_aa ? 1 : 0} tc=${response.flag_tc ? 1 : 0} ` +
            `soa=${soa ? 1 : 0} [${answers.join(", ")}]`,
        );
      } catch (err) {
        resolve(`UNDECODABLE ${(err as Error).message}`);
      }
    });
    socket.on("error", () => { clearTimeout(timer); socket.close(); resolve("SOCKET-ERROR"); });
    socket.send(query, server.port, server.host);
  });
}

const { values } = parseArgs({
  options: {
    old: { type: "string" }, new: { type: "string" }, queries: { type: "string" },
    concurrency: { type: "string", default: "20" }, limit: { type: "string" },
  },
});
if (!values.old || !values.new || !values.queries) {
  console.error("usage: node tools/compare-dns.ts --old HOST[:PORT] --new HOST[:PORT] --queries FILE");
  process.exit(2);
}
const oldServer = parseServer(values.old);
const newServer = parseServer(values.new);

let queries: { name: string; type: string }[] = [];
for (const line of readFileSync(values.queries, "utf8").split("\n")) {
  const [name, rawType] = line.trim().split(/\s+/);
  if (!name || !rawType || !/^[A-Za-z0-9._*-]+$/.test(name)) continue;
  const type = /^\d+$/.test(rawType) ? TYPE_NAMES[Number(rawType)] : rawType.toUpperCase();
  if (!type) continue;
  queries.push({ name, type });
}
if (values.limit) queries = queries.slice(0, Number(values.limit));

let same = 0;
const differences = new Map<string, string[]>();
let next = 0;
async function worker(): Promise<void> {
  while (next < queries.length) {
    const { name, type } = queries[next++]!;
    const [a, b] = await Promise.all([ask(oldServer, name, type), ask(newServer, name, type)]);
    if (a === b) {
      same++;
      continue;
    }
    // Group differences by their shape, with names removed, so patterns stand out.
    const shape = `old: ${a.replace(/\[.*\]/, (m) => (m === "[]" ? "[]" : "[…]"))}\n  new: ${b.replace(/\[.*\]/, (m) => (m === "[]" ? "[]" : "[…]"))}`;
    const list = differences.get(shape) ?? [];
    list.push(`${name} ${type}\n      old ${a}\n      new ${b}`);
    differences.set(shape, list);
  }
}
await Promise.all(Array.from({ length: Number(values.concurrency) }, worker));

console.log(`${queries.length} queries, ${same} identical, ${queries.length - same} different`);
for (const [shape, list] of [...differences].sort((x, y) => y[1].length - x[1].length)) {
  console.log(`\n${list.length} × ${shape}`);
  for (const example of list.slice(0, 5)) console.log(`    ${example}`);
}
