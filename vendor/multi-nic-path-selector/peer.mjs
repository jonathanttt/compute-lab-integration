import { checkPeer, echo } from "./transport.mjs";

try {
  const [ip = "127.0.0.1", value = "41000"] = process.argv.slice(2);
  if (process.argv.length > 4 || !/^\d+$/.test(value))
    throw Error("Usage: node peer.mjs [ip] [port]");
  const port = Number(value);
  checkPeer(ip, port);
  const server = await echo(ip, port);
  console.log(
    "Listening for UDP probes and work on " + ip + ":" + port + " (Ctrl+C to stop)",
  );
  function stop() {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    server.close();
    console.log("Received probes: " + server.counts.probe + " | work: " + server.counts.work);
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
