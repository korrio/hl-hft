import { ControlBridge } from "./bridge";
import { HftEngine } from "./engine";

const CONTROL_WS_URL = process.env.CONTROL_WS_URL || "ws://127.0.0.1:4010/ws/engine";
const ENGINE_HTTP_PORT = Number(process.env.ENGINE_PORT || 4011);

let engine!: HftEngine;

const bridge = new ControlBridge(CONTROL_WS_URL, {
  onCommand: (cmd) => {
    switch (cmd.type) {
      case "sync_config":
        engine.applyConfig(cmd.data);
        break;
      case "kill_switch":
        if (cmd.active) engine.engageKillSwitch(cmd.reason);
        else engine.resetKillSwitch(cmd.reason);
        break;
      case "toggle_recorder":
        engine.toggleRecorder(cmd.active);
        break;
      case "reset_paper":
        engine.resetPaper();
        break;
      case "ping_deadman":
        void engine.pingDeadMan();
        break;
      case "cancel_all_exchange":
        void engine.cancelAllExchange();
        break;
    }
  },
});

engine = new HftEngine((msg) => bridge.send(msg));
engine.start();
bridge.start();

// Lightweight standalone health & status endpoint on port 4011
const server = Bun.serve({
  hostname: process.env.ENGINE_HOST || "127.0.0.1",
  port: ENGINE_HTTP_PORT,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/status" || url.pathname === "/health") {
      return Response.json(engine.getTelemetry());
    }
    return new Response("HL-HFT Engine Running. GET /status for telemetry.", { status: 200 });
  },
});

console.log(`[engine] HL-HFT execution engine listening on http://localhost:${server.port}/status`);

process.on("SIGINT", () => {
  engine.stop();
  bridge.stop();
  process.exit(0);
});
