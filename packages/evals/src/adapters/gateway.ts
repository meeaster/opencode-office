import { connect, createServer } from "node:net";

// The builder's only route out. It forwards TLS untouched, after reading the
// server name from the ClientHello, so no client needs proxy support and no
// request or credential is visible here.
function serverName(data: Buffer) {
  const parts: Array<Buffer> = [];
  let at = 0;
  for (;;) {
    if (data.length < at + 5) {
      return undefined;
    }
    if (data[at] !== 22) {
      return null;
    }
    const end = at + 5 + data.readUInt16BE(at + 3);
    if (data.length < end) {
      return undefined;
    }
    parts.push(data.subarray(at + 5, end));
    at = end;
    const hello = Buffer.concat(parts);
    if (hello.length >= 4 && hello.length >= 4 + hello.readUIntBE(1, 3)) {
      try {
        return name(hello);
      } catch {
        return null;
      }
    }
  }
}
function name(hello: Buffer) {
  if (hello[0] !== 1) {
    return null;
  }
  let at = 38;
  at += 1 + hello[at];
  at += 2 + hello.readUInt16BE(at);
  at += 1 + hello[at];
  const end = at + 2 + hello.readUInt16BE(at);
  at += 2;
  while (at + 4 <= end) {
    const type = hello.readUInt16BE(at),
      size = hello.readUInt16BE(at + 2);
    if (type === 0) {
      const length = hello.readUInt16BE(at + 7);
      return hello.toString("latin1", at + 9, at + 9 + length).toLowerCase();
    }
    at += 4 + size;
  }
  return null;
}
export function gateway(
  hosts: Array<string>,
  port: number,
  target = (host: string) => ({ host, port: 443 }),
) {
  const server = createServer((client) => {
    let head: Buffer = Buffer.alloc(0);
    client.setTimeout(15_000, () => client.destroy());
    client.on("error", () => client.destroy());
    client.on("data", function read(chunk: Buffer) {
      head = Buffer.concat([head, chunk]);
      const host = serverName(head);
      if (host === undefined && head.length < 65_536) {
        return;
      }
      client.off("data", read);
      client.pause();
      if (!host || !hosts.includes(host)) {
        client.destroy();
        return;
      }
      client.setTimeout(0);
      const upstream = connect(target(host), () => {
        upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });
  });
  server.listen(port, "0.0.0.0", () => process.stdout.write("ready\n"));
  return server;
}
if (process.env.EVALS_GATEWAY_HOSTS) {
  gateway(process.env.EVALS_GATEWAY_HOSTS.split(","), 443);
}
