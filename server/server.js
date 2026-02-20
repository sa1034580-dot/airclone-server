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
  const [dcStatus, setDcStatus] = useState("closed");

  // device-side: show taps received
  const [lastTap, setLastTap] = useState(null);

  const wsRef = useRef(null);
  const pcRef = useRef(null);
  const dcRef = useRef(null);

  const localStreamRef = useRef(null);

  const remoteVideoRef = useRef(null);
  const remoteBoxRef = useRef(null);

  // ---- IMPORTANT: queue ICE until remoteDescription is set ----
  const pendingCandidatesRef = useRef([]);

  const myId = useMemo(() => {
    if (role === "device") return deviceIdFromUrl;
    return "parent-001";
  }, [role, deviceIdFromUrl]);

  // -------- cleanup helpers --------
  function closeAll() {
    // DataChannel
    try {
      dcRef.current?.close();
    } catch {}
    dcRef.current = null;
    setDcStatus("closed");

    // PeerConnection
    try {
      pcRef.current?.getSenders()?.forEach((s) => {
        try {
          if (s.track) s.track.stop?.();
        } catch {}
      });
      pcRef.current?.close();
    } catch {}
    pcRef.current = null;

    pendingCandidatesRef.current = [];
    setCallStatus("Idle");
  }

  // -------- WebSocket connect + register --------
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

      if (msg.type === "signal") {
        await handleSignal(msg.from, msg.data);
      }

      if (msg.type === "error") console.log("Server error:", msg.error);
    };

    ws.onclose = () => setStatus("Disconnected");
    ws.onerror = () => setStatus("Connection error");

    return () => {
      try {
        ws.close();
      } catch {}
      closeAll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myId, role]);

  // -------- WebRTC helpers --------
  function createPeerConnection(peerIdToSignal, isCaller) {
    // Always start clean (prevents ghost tracks / stale DC)
    closeAll();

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
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected" || pc.connectionState === "closed") {
        // Optional: auto cleanup
        // closeAll();
      }
    };

    pc.ontrack = (e) => {
      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = e.streams[0];
      }
    };

    // --- DataChannel ---
    if (isCaller) {
      // Parent creates the channel
      const dc = pc.createDataChannel("control", { ordered: true });
      wireDataChannel(dc);
    } else {
      // Device receives the channel
      pc.ondatachannel = (event) => {
        wireDataChannel(event.channel);
      };
    }

    pcRef.current = pc;
    return pc;
  }

  function wireDataChannel(dc) {
    dcRef.current = dc;

    const setState = () => setDcStatus(dc.readyState);
    setState();

    dc.onopen = setState;
    dc.onclose = setState;
    dc.onerror = setState;

    dc.onmessage = (evt) => {
      // Device receives control commands here
      try {
        const msg = JSON.parse(evt.data);
        if (role === "device") {
          if (msg.type === "tap") {
            setLastTap({ x: msg.x, y: msg.y, t: Date.now() });
            console.log("TAP received:", msg);
          }
          if (msg.type === "key") {
            console.log("KEY received:", msg);
          }
        }
      } catch {
        console.log("DC message:", evt.data);
      }
    };
  }

  async function ensureLocalStreamIfDevice() {
    if (role !== "device") return null;
    if (localStreamRef.current) return localStreamRef.current;

    // Web simulator: camera stream
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    localStreamRef.current = stream;
    return stream;
  }

  async function flushPendingIce(pc) {
    const list = pendingCandidatesRef.current;
    if (!pc?.remoteDescription || !list.length) return;

    pendingCandidatesRef.current = [];
    for (const c of list) {
      try {
        await pc.addIceCandidate(c);
      } catch (e) {
        console.log("ICE flush error", e);
      }
    }
  }

  async function handleSignal(fromId, data) {
    let pc = pcRef.current;

    if (!pc) {
      // If we don't have a PC yet:
      // - parent is caller
      // - device is callee
      pc = createPeerConnection(fromId, role === "parent");
    }

    if (data.sdp) {
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));

      // Now that remoteDescription exists, we can safely add queued ICE
      await flushPendingIce(pc);

      if (data.sdp.type === "offer") {
        const stream = await ensureLocalStreamIfDevice();
        if (stream) {
          // Remove any prior senders (reconnect safety)
          pc.getSenders().forEach((s) => {
            try {
              if (s.track) pc.removeTrack(s);
            } catch {}
          });
          stream.getTracks().forEach((t) => pc.addTrack(t, stream));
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
      const ice = new RTCIceCandidate(data.candidate);
      // If remoteDescription not set yet, queue it (fixes "Failed to set remote answer sdp" race)
      if (!pc.remoteDescription) {
        pendingCandidatesRef.current.push(ice);
        return;
      }
      try {
        await pc.addIceCandidate(ice);
      } catch (e) {
        console.log("ICE add error", e);
      }
    }
  }

  // -------- Parent actions --------
  function refreshDevices() {
    wsRef.current?.send(JSON.stringify({ type: "list_devices" }));
  }

  async function connectToDevice(targetDeviceId) {
    setCallStatus("Calling...");

    const pc = createPeerConnection(targetDeviceId, true); // parent is caller

    // Parent is view-only, but still good to use transceiver recvonly for reliability
    pc.addTransceiver("video", { direction: "recvonly" });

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

  function sendControl(msg) {
    const dc = dcRef.current;
    if (!dc || dc.readyState !== "open") {
      console.log("DataChannel not open");
      return;
    }
    dc.send(JSON.stringify(msg));
  }

  // Parent click/touch on video -> normalized coords (0..1) based on actual video element box
  function onRemotePointerDown(e) {
    if (e.button !== undefined && e.button !== 0) return; // left click only
    const video = remoteVideoRef.current;
    if (!video) return;

    const rect = video.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;

    const nx = Math.max(0, Math.min(1, x));
    const ny = Math.max(0, Math.min(1, y));

    sendControl({
      type: "tap",
      x: nx,
      y: ny,
      // extra metadata helps mapping inside APK
      viewW: Math.round(rect.width),
      viewH: Math.round(rect.height),
      ts: Date.now(),
    });
  }

  // -------- UI --------
  if (role === "device") {
    return (
      <div style={{ padding: 20, fontFamily: "Arial" }}>
        <h2>Device Simulator (Kid)</h2>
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
          <b>DataChannel:</b> {dcStatus}
        </p>

        <p>Leave this tab open. Parent will connect and send taps.</p>

        <div style={{ marginTop: 14, padding: 12, border: "1px solid #ccc", width: 420, maxWidth: "100%" }}>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>Last tap received</div>
          {lastTap ? (
            <div>
              x: <b>{lastTap.x.toFixed(3)}</b> &nbsp; y: <b>{lastTap.y.toFixed(3)}</b>
            </div>
          ) : (
            <div>No taps yet</div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div style={{ padding: 20, fontFamily: "Arial" }}>
      <h2>Parent Controller</h2>
      <p>Status: {status}</p>

      <button onClick={refreshDevices}>Refresh Devices</button>

      <h3 style={{ marginTop: 16 }}>Devices</h3>
      {devices.length === 0 ? (
        <p>No devices found</p>
      ) : (
        <ul>
          {devices.map((d) => (
            <li key={d.id} style={{ marginBottom: 8 }}>
              <b>{d.name}</b> — {d.online ? "Online" : "Offline"}
              {d.online && (
                <button style={{ marginLeft: 10 }} onClick={() => connectToDevice(d.id)}>
                  Connect
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <h3 style={{ marginTop: 16 }}>Remote Video (click/tap to send TAP)</h3>
      <div
        ref={remoteBoxRef}
        style={{
          width: 420,
          maxWidth: "100%",
          border: "2px solid #333",
          padding: 8,
          userSelect: "none",
        }}
      >
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          style={{ width: "100%", cursor: "crosshair", touchAction: "manipulation" }}
          onPointerDown={onRemotePointerDown}
          title="Click/tap anywhere on the video to send a tap to the device"
        />
      </div>

      <p style={{ marginTop: 10 }}>
        <b>WebRTC:</b> {callStatus} &nbsp; | &nbsp; <b>DataChannel:</b> {dcStatus}
      </p>

      <p style={{ marginTop: 14, fontSize: 13, opacity: 0.85 }}>
        Device simulator tab:
        <br />
        <code>http://localhost:5173/?role=device&id=device-001</code>
      </p>
    </div>
  );
}