import { useEffect, useState } from "react";
import { getProviders } from "next-auth/react";

export function getSafeCallbackUrl() {
  if (typeof window === "undefined") return "/";
  const value = new URLSearchParams(window.location.search).get("callbackUrl");
  return value && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") ? value : "/";
}

export function useGoogleAvailable() {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let active = true;
    getProviders().then((providers) => {
      if (active) setAvailable(Boolean(providers?.google));
    }).catch(() => { if (active) setAvailable(false); });
    return () => { active = false; };
  }, []);
  return available;
}
