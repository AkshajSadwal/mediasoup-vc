const createWebRtcTransport = async (router) => {
  // Local-development mode: when no announced IP is configured, bind to
  // loopback so the ICE candidate is directly usable by localhost clients.
  // For LAN/public deployment, set MEDIASOUP_LISTEN_IP/ANNOUNCED_IP explicitly.
  const listenIp =
    process.env.MEDIASOUP_ANNOUNCED_IP
      ? process.env.MEDIASOUP_LISTEN_IP || "0.0.0.0"
      : "127.0.0.1";
  const announcedIp =
    process.env.MEDIASOUP_ANNOUNCED_IP || undefined;

  const transport = await router.createWebRtcTransport({
    listenIps: [
      {
        ip: listenIp,
        announcedIp,
      },
    ],
    enableUdp: true,
    enableTcp: true,
    enableSctp: true,
    maxSendMessageSize: 32768,
    maxReceiveMessageSize: 32768,
    sctpSendBufferSize: 262144,
    sctpPerStreamSendQueueLimit: 196608,
    preferUdp: true,
  });

  transport.on("dtlsstatechange", (state) => {
    if (state === "closed") {
      transport.close();
    }
  });

  return transport;
};

export default createWebRtcTransport;
