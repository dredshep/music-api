/**
 * The second way to MusicBrainz and ListenBrainz, over IPv6.
 *
 * Docker has no IPv6 on this server, and switching it on could cost the host
 * its route. So this runs on the host's network, opens no port, and passes the
 * bytes of a socket file on to one fixed address each. They stay encrypted.
 */
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";

const DIR = process.env.METABRAINZ_RELAY_DIR ?? "/run/relay";
const HOSTS = ["musicbrainz.org", "api.listenbrainz.org", "labs.api.listenbrainz.org"];

mkdirSync(DIR, { recursive: true });
for (const host of HOSTS) {
  const socket = `${DIR}/${host}.sock`;
  rmSync(socket, { force: true });
  net.createServer((inside) => {
    const outside = net.connect({ host, port: 443, family: 6 });
    const end = () => { inside.destroy(); outside.destroy(); };
    for (const side of [inside, outside]) side.setTimeout(60_000, end).on("error", end).on("close", end);
    inside.pipe(outside);
    outside.pipe(inside);
  }).listen(socket, () => console.log(JSON.stringify({ event: "relay_ready", host })));
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
