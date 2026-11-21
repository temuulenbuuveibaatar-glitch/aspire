// Pure geo helpers and Erdenet constants shared by server code and the browser (no env, no fetch).
import type { Lang } from "@/lib/lang";

export interface LatLng {
  lat: number;
  lng: number;
}

/** Great-circle distance in km. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const GOOGLE_LANG: Record<Lang, string> = { mn: "mn", zh: "zh-CN", en: "en", ru: "ru", de: "de" };
export const googleLanguage = (lang: Lang): string => GOOGLE_LANG[lang] ?? "en";

/** Erdenet's centre; the city's live bus feed covers 30 km around it. */
export const ERDENET_CENTER: LatLng = { lat: 49.0333, lng: 104.0833 };
export const isErdenet = (lat: number, lng: number): boolean => haversineKm({ lat, lng }, ERDENET_CENTER) <= 30;
/** Owner of the Erdenet transit feed, credited wherever its data is shown. */
export const ERDENET_CREDIT = "Орхон ТКХДТ";
/** Ulaanbaatar's bounding box (the city and its ger districts), for U Money's open bus tracker (lib/ub-transit). */
export const isUlaanbaatar = (lat: number, lng: number): boolean => lat >= 47.75 && lat <= 48.05 && lng >= 106.6 && lng <= 107.25;
export const UB_CREDIT = "U Money";
/** Berlin and Brandenburg (the VBB area), for the transport.rest API (lib/vbb-transit). */
export const isBerlinBrandenburg = (lat: number, lng: number): boolean => lat >= 51.3 && lat <= 53.6 && lng >= 11.2 && lng <= 14.8;
export const VBB_CREDIT = "VBB / BVG via transport.rest";
/** Greater London, for TfL's Unified API (lib/tfl-transit): stops and live arrival predictions, no vehicle positions. */
export const isLondon = (lat: number, lng: number): boolean => lat >= 51.28 && lat <= 51.7 && lng >= -0.52 && lng <= 0.34;
export const TFL_CREDIT = "Powered by TfL Open Data";
