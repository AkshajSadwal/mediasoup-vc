import { useSyncExternalStore } from "react";

const query = "(prefers-reduced-motion: reduce)";

function watch(callback) {
  const preference = window.matchMedia(query);
  preference.addEventListener("change", callback);
  return () => preference.removeEventListener("change", callback);
}

export function useReducedMotion(setting) {
  const preference = useSyncExternalStore(watch, () => window.matchMedia(query).matches, () => false);
  return setting || preference;
}
