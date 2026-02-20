const WebSocket = require("ws");

const ws = new WebSocket("ws://localhost:8080");

ws.on("open", () => {
  console.log("Kid device connected");

  ws.send(JSON.stringify({
    type: "register",
    id: "device-001",
    role: "device",
    name: "Kid Android 10",
    platform: "android"
  }));

  setInterval(() => {
    ws.send(JSON.stringify({ type: "ping" }));
  }, 5000);
});

ws.on("message", (msg) => {
  console.log("Received:", msg.toString());
});