// UDP ping listener, ported from legacy/sandcats/server/udppings.js.
//
// Every Sandstorm server using sandcats sends, once a minute, a datagram containing
// "<hostname> <secret>", where the secret is 16 random ASCII characters. If the hostname is
// registered with the packet's source address, we stay silent. Otherwise we echo the secret,
// and the client, seeing its own secret come back, calls /update over HTTPS.
//
// The secret stops a third party from making clients call /update by spraying packets at
// them: a reply only counts if it carries the secret the client just sent.
//
// Replying to unknown hostnames lets anyone make us send a packet to a spoofed address, but
// there is no amplification: the reply is the 16-byte secret, never larger than the request
// that carried it (which also holds the hostname and a space).
//
// New in the rewrite:
// - A ping from the registered address refreshes the host's last_seen (store.touch), which is
//   what keeps an active host from being expired. Any other ping does not, so unauthenticated
//   packets cannot keep a dead host alive; they provoke an /update, which is authenticated.
// - A blocked host gets no reply, so its server does not hammer /update for nothing.
// - Malformed packets are ignored. (Legacy threw an exception on them.)

import { createSocket } from "node:dgram";

import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";
import type { Store } from "./store.ts";

const SECRET_LENGTH = 16;

/**
 * Decide how to answer one ping. Returns the reply datagram, or null to stay silent.
 * `sourceIp` is the IPv4 address the packet came from.
 */
export function handlePing(store: Store, message: Buffer, sourceIp: string): Buffer | null {
  // Legacy decoded the packet as ASCII and split on single spaces; extra fields are ignored.
  // latin1 maps each byte to one character, so the secret's length in characters is its
  // length in bytes and re-encoding it gives back the original bytes.
  const parts = message.toString("latin1").split(" ");
  const hostname = parts[0] ?? "";
  const secret = parts[1];
  if (secret === undefined || secret.length !== SECRET_LENGTH) return null;

  const host = hostname === "" ? undefined : store.getHost(hostname.toLowerCase());
  if (host?.blocked) return null;
  if (host && host.ip !== null && host.ip === sourceIp) {
    store.touch(host.hostname);
    return null;
  }
  return Buffer.from(secret, "latin1");
}

export interface PingServer {
  port: number;
  close(): Promise<void>;
}

export function startPingServer(store: Store, config: Config, log: Logger): Promise<PingServer> {
  const socket = createSocket("udp4");

  socket.on("message", (message, remote) => {
    let reply: Buffer | null;
    try {
      reply = handlePing(store, message, remote.address);
    } catch (err) {
      // E.g. the database is momentarily unavailable. Drop the packet; the client pings again
      // in a minute.
      log.error("ping.error", { ip: remote.address, err });
      return;
    }
    if (reply) {
      socket.send(reply, remote.port, remote.address, (err) => {
        if (err) log.error("ping.send-error", { ip: remote.address, err });
      });
    }
  });

  return new Promise((resolve, reject) => {
    const onStartupError = (err: Error): void => reject(err);
    socket.once("error", onStartupError);
    socket.bind(config.pingPort, config.bindAddress, () => {
      socket.off("error", onStartupError);
      // After startup, errors (e.g. ICMP-induced send failures) are logged, never thrown.
      socket.on("error", (err) => log.error("ping.socket-error", { err }));
      resolve({
        port: socket.address().port,
        close: () => new Promise<void>((done) => socket.close(() => done())),
      });
    });
  });
}
