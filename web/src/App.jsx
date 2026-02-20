import { useEffect, useMemo, useRef, useState } from "react";

function getQueryParam(name) {
  return new URLSearchParams(window.location.search).get(name);
}

export default function App() {
  const role = getQueryParam("role") || "parent"; // parent | device
  const deviceIdFromUrl = getQueryParam("id") || "device-001";

  const [status, setStatus] = useState("Connecting...");
  const [devices, setDevices] = useState([]);
  const [callStatus, setCallStatus] = useState("Idle");
  const [mode, setMode] = useState("both"); // screen | camera | both

  const wsRef = useRef(null);
  const pcRef = useRef(null);

  // Web-device simulator capture refs
  const screenStreamRef = useRef(null);
  const camStreamRef = useRef(null);

  // Parent remote video refs
  const remoteScreenVideoRef = useRef(null);
  const remoteCamVideoRef = useRef(null);

  // Track routing (first video => screen, second video => camera) for web simulator
  const recvVideoCountRef = useRef(0);

  const myId = useMemo(() => {
    if (role === "device") return deviceIdFromUrl;
    return "parent-001";
  }, [role, deviceIdFromUrl]);

  // ---- WebSocket connect + register ----
  useEffect(() => {
    const ws = new WebSocket("ws://localhost:8080");
    wsRef.current = ws;

    ws.onopen = () => {
      setStatus("Connected to server");
      ws.send(
        JSON.stringify({
          type: "register",
          id: myId,
          role,
          name: role === "device" ? "Kid Android 10" : "Windows Parent",
          platform: role === "device" ? "web-device" : "windows-web",
        })
      );
    };

    ws.onmessage = async (event) => {
      const msg = JSON.parse(event.data);

      if (msg.type === "devices") setDevices(msg.devices || []);

      if (msg.type === "control" && role === "device") {
        // parent -> device: { action: "start", mode: "screen"|"camera"|"both" }
        await handleControl(msg.from, msg.data);
      }

      if (msg.type === "signal") {
        await handleSignal(msg.from, msg.data);
      }

      if (msg.type === "error") console.log("Server error:", msg.error);
    };

    ws.onclose = () => setStatus("Disconnected");
    ws.onerror = () => setStatus("Connection error");

    return () => ws.close();
  }, [myId, role]);

  // ---- WebRTC helpers ----
  function closePeer() {
    try {
      pcRef.current?.close();
    } catch {}
    pcRef.current = null;
    recvVideoCountRef.current = 0;
    setCallStatus("Idle");
  }

  function createPeerConnection(peerIdToSignal, expectedMode) {
    closePeer();

    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        wsRef.current?.send(
          JSON.stringify({
            type: "signal",
            to: peerIdToSignal,
            data: { candidate: e.candidate },
          })
        );
      }
    };

    pc.onconnectionstatechange = () => {
      setCallStatus(pc.connectionState);
      if (pc.connectionState === "failed" || pc.connectionState === "closed" || pc.connectionState === "disconnected") {
        // optional cleanup
      }
    };

    // Parent: expect up to 2 video tracks
    if (role === "parent") {
      const wantScreen = expectedMode === "screen" || expectedMode === "both";
      const wantCam = expectedMode === "camera" || expectedMode === "both";

      if (wantScreen) pc.addTransceiver("video", { direction: "recvonly" });
      if (wantCam) pc.addTransceiver("video", { direction: "recvonly" });
    }

    pc.ontrack = (e) => {
      // Route tracks:
      // - In real Android APK, you can set streamIds "screen" and "camera" and route by e.streams[0].id
      // - In this web simulator, we route by arrival order (first video=screen, second=camera)
      if (e.track.kind !== "video") return;

      const stream = e.streams?.[0];
      const streamId = stream?.id || "";

      // Preferred routing if streamId is explicitly "screen"/"camera"
      if (streamId === "screen" && remoteScreenVideoRef.current) {
        remoteScreenVideoRef.current.srcObject = stream;
        return;
      }
      if (streamId === "camera" && remoteCamVideoRef.current) {
        remoteCamVideoRef.current.srcObject = stream;
        return;
      }

      // Fallback routing by order
      recvVideoCountRef.current += 1;
      if (recvVideoCountRef.current === 1) {
        if (remoteScreenVideoRef.current) remoteScreenVideoRef.current.srcObject = stream;
      } else {
        if (remoteCamVideoRef.current) remoteCamVideoRef.current.srcObject = stream;
      }
    };

    pcRef.current = pc;
    return pc;
  }

  async function ensureScreenStreamIfDevice() {
    if (role !== "device") return null;
    if (screenStreamRef.current) return screenStreamRef.current;

    // Web simulator screen capture
    const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    screenStreamRef.current = screen;

    // stop cleanup
    screen.getVideoTracks()[0].addEventListener("ended", () => {
      screenStreamRef.current = null;
    });

    return screen;
  }

  async function ensureCamStreamIfDevice() {
    if (role !== "device") return null;
    if (camStreamRef.current) return camStreamRef.current;

    const cam = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    camStreamRef.current = cam;

    cam.getVideoTracks()[0].addEventListener("ended", () => {
      camStreamRef.current = null;
    });

    return cam;
  }

  async function handleControl(fromId, data) {
    // Device receives "start" instruction before/around offer
    // We just store streams ready; actual addTrack happens when offer arrives
    if (data?.action !== "start") return;

    if (data.mode === "screen" || data.mode === "both") await ensureScreenStreamIfDevice();
    if (data.mode === "camera" || data.mode === "both") await ensureCamStreamIfDevice();
  }

  async function handleSignal(fromId, data) {
    let pc = pcRef.current;
    if (!pc) pc = createPeerConnection(fromId, "both");

    if (data.sdp) {
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));

      if (data.sdp.type === "offer") {
        // Device answering the parent offer: add tracks based on what we have
        if (role === "device") {
          // IMPORTANT: add tracks in the same order as parent transceivers: screen then camera
          const screen = screenStreamRef.current;
          const cam = camStreamRef.current;

          // Remove any existing senders (reconnect scenarios)
          pc.getSenders().forEach((s) => {
            try {
              if (s.track) pc.removeTrack(s);
            } catch {}
          });

          if (screen) {
            screen.getTracks().forEach((t) => pc.addTrack(t, screen));
          }
          if (cam) {
            cam.getTracks().forEach((t) => pc.addTrack(t, cam));
          }
        }

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        wsRef.current?.send(
          JSON.stringify({
            type: "signal",
            to: fromId,
            data: { sdp: pc.localDescription },
          })
        );
      }
    }

    if (data.candidate) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
      } catch (e) {
        console.log("ICE add error", e);
      }
    }
  }

  // ---- Parent actions ----
  function refreshDevices() {
    wsRef.current?.send(JSON.stringify({ type: "list_devices" }));
  }

  async function connectToDevice(targetDeviceId, desiredMode) {
    setCallStatus("Calling...");

    // Tell device what we want (APK will use this too)
    wsRef.current?.send(
      JSON.stringify({
        type: "control",
        to: targetDeviceId,
        data: { action: "start", mode: desiredMode }, // screen|camera|both
      })
    );

    const pc = createPeerConnection(targetDeviceId, desiredMode);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    wsRef.current?.send(
      JSON.stringify({
        type: "signal",
        to: targetDeviceId,
        data: { sdp: pc.localDescription },
      })
    );
  }

  // ---- UI ----
  if (role === "device") {
    return (
      <div style={{ padding: 20, fontFamily: "Arial" }}>
        <h2>Device Simulator (Web)</h2>
        <p>
          <b>ID:</b> {myId}
        </p>
        <p>
          <b>Status:</b> {status}
        </p>
        <p>
          <b>WebRTC:</b> {callStatus}
        </p>
        <p>
          Leave this tab open. Parent can request Screen (getDisplayMedia) and/or Camera (getUserMedia).
        </p>
        <p style={{ fontSize: 13, opacity: 0.85 }}>
          Tip: If you want “screen mirroring” here, choose <b>Share a tab/window</b> in the prompt.
        </p>
      </div>
    );
  }

  return (
    <div style={{ padding: 20, fontFamily: "Arial" }}>
      <h2>Parent Controller</h2>
      <p>Status: {status}</p>

      <button onClick={refreshDevices}>Refresh Devices</button>

      <div style={{ marginTop: 12 }}>
        <label>
          Mode:&nbsp;
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="screen">Screen</option>
            <option value="camera">Camera</option>
            <option value="both">Both</option>
          </select>
        </label>
      </div>

      <h3 style={{ marginTop: 16 }}>Devices</h3>
      {devices.length === 0 ? (
        <p>No devices found</p>
      ) : (
        <ul>
          {devices.map((d) => (
            <li key={d.id} style={{ marginBottom: 8 }}>
              <b>{d.name}</b> — {d.online ? "Online" : "Offline"}{" "}
              {d.online && (
                <button style={{ marginLeft: 10 }} onClick={() => connectToDevice(d.id, mode)}>
                  Connect
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <h3 style={{ marginTop: 16 }}>Remote Screen</h3>
      <div style={{ width: 520, maxWidth: "100%", border: "1px solid #ccc", padding: 8 }}>
        <video ref={remoteScreenVideoRef} autoPlay playsInline style={{ width: "100%" }} />
      </div>

      <h3 style={{ marginTop: 16 }}>Remote Camera</h3>
      <div style={{ width: 260, maxWidth: "100%", border: "1px solid #ccc", padding: 8 }}>
        <video ref={remoteCamVideoRef} autoPlay playsInline style={{ width: "100%" }} />
      </div>

      <p style={{ marginTop: 10 }}>
        <b>WebRTC:</b> {callStatus}
      </p>

      <p style={{ marginTop: 14, fontSize: 13, opacity: 0.85 }}>
        Open a second tab for the web device simulator:
        <br />
        <code>http://localhost:5173/?role=device&id=device-001</code>
      </p>
    </div>
  );
}