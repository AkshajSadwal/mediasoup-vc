import { lazy, Suspense } from "react";

// Share one on-demand image runtime between the landing page and meeting.
const Image = lazy(() => import("next/image"));

// Keep external avatars and local previews out of the shared optimization cache.
export default function ProfileImage({ src, size, alt = "", className = "" }) {
  const url = /^(https?:|data:|blob:)/i.test(src) ? src : (process.env.NEXT_PUBLIC_BACKEND_URL || "") + src;
  return <Suspense fallback={<span aria-hidden="true" style={{ width: size, height: size }} />}>
    <Image unoptimized src={url} width={size} height={size} alt={alt}
      referrerPolicy="no-referrer" className={"object-cover " + className} />
  </Suspense>;
}
