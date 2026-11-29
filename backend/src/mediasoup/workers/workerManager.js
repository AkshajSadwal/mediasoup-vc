import mediasoup from "mediasoup";

let worker;

const mediaCodecs = [
  {
    kind: "audio",
    mimeType: "audio/opus",
    clockRate: 48000,
    channels: 2,
  },
  {
    kind: "video",
    mimeType: "video/VP8",
    clockRate: 90000,
    parameters: {
      "x-google-start-bitrate": 1000,
    },
  },
];

export const initializeWorker = async (onFailure) => {
  worker = await mediasoup.createWorker({
    rtcMinPort: Number(process.env.MEDIASOUP_RTC_MIN_PORT) || 2000,
    rtcMaxPort: Number(process.env.MEDIASOUP_RTC_MAX_PORT) || 2100,
  });

  console.log(`worker pid ${worker.pid}`);

  worker.once("died", () => {
    console.error("MediaSoup worker exited unexpectedly.");
    onFailure?.();
  });

  return worker;
};

export const getWorker = () => worker;

export const getMediaCodecs = () => mediaCodecs;