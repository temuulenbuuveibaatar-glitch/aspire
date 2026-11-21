// Air quality (spec improvement 8): a dial whose arc is the US AQI's place on the six-band scale,
// with the number at its centre; the category word in a tag with its band's colour beside it (colour
// is never the only signal); the six bands as a barcode with a marker; advice, PM2.5 when known, and
// the source line. The styles are in hero.css, which the station loads.

import { Wind } from "lucide-react";
import { AQI_ORDER, aqiCategory, type AmbientAir } from "@/lib/ambient-types";
import type { Lang } from "@/lib/lang";
import { Card, type CardState, type Provenance } from "@/components/v6/Card";
import { Gauge, Odometer } from "@/components/v6/hud";
import { textFor } from "@/components/v6/text";

/** Upper bound of each band, good to hazardous. */
const BANDS = [50, 100, 150, 200, 300, 500];

/** 0..1 along a scale of six equal bands (AQI above 500 pins to the end). */
export function aqiPosition(aqi: number): number {
  const v = Math.max(0, Math.min(500, aqi));
  const i = BANDS.findIndex((b) => v <= b);
  const lo = i ? BANDS[i - 1] : 0;
  return (i + (v - lo) / (BANDS[i] - lo)) / BANDS.length;
}

interface AirCardProps {
  lang: Lang;
  air: AmbientAir | null;
  /** micrograms per cubic metre, when the provider gives it. */
  pm25?: number | null;
  prov?: Provenance | null;
  state?: CardState;
  /** The panel's three digits ("006"); a plain number only sets its place in the entrance order. */
  index?: string | number;
  onRetry?: () => void;
  className?: string;
}

export function AirCard({ lang, air, pm25, prov, state = "ready", index, onRetry, className }: AirCardProps) {
  const t = textFor(lang);
  const ok = air && Number.isFinite(air.aqi);
  if (!ok) return <Card title={t.air} icon={<Wind />} lang={lang} state={state === "ready" ? "empty" : state} emptyText={t.noAir} index={index} onRetry={onRetry} className={className} />;
  const aqi = Math.round(air.aqi);
  // Trust the number over a category that disagrees with it.
  const cat = aqiCategory(aqi);
  const sev = AQI_ORDER.indexOf(cat);
  const advice = t.advice[sev === 0 ? 0 : sev <= 2 ? 1 : 2];
  const at = aqiPosition(aqi);
  return (
    <Card title={t.air} icon={<Wind />} lang={lang} state={state} prov={prov} index={index} onRetry={onRetry} className={className}>
      <div className="hr-air flex flex-col gap-3.5">
        <div className="hr-air-top">
          {/* One image for a screen reader: "US AQI: 57, Moderate". The figure inside is its picture,
              so the dial draws no cross through its centre. */}
          <Gauge value={at} min={0} max={1} label={t.usAqi} valueText={`${aqi}, ${t.aqi[cat]}`} crosshair={false} className="hr-air-gauge">
            <data value={aqi} className="hr-air-figure">
              <Odometer value={aqi} />
            </data>
            <span className="hud-readout hr-air-unit" data-muted>
              {t.usAqi}
            </span>
          </Gauge>
          <div className="flex min-w-0 flex-col items-start gap-2">
            <span className="hud-tag hr-air-tag">
              <span aria-hidden className="hr-air-swatch" style={{ background: `var(--color-aqi-${sev + 1})` }} />
              {t.aqi[cat]}
            </span>
            <p className="text-copy text-ink-muted">{advice}</p>
          </div>
        </div>
        {/* The scale: decoration, the dial above already says the number and its band. */}
        <div aria-hidden className="hr-scale">
          {BANDS.map((_, i) => (
            <i key={i} data-on={i === sev ? "" : undefined} data-past={i < sev ? "" : undefined} />
          ))}
          <span className="hr-scale-mark" style={{ left: `${(at * 100).toFixed(1)}%` }} />
        </div>
        {pm25 != null && Number.isFinite(pm25) && (
          <p className="hud-readout hr-pm" data-muted>
            <span>PM2.5</span>
            <span className="text-ink normal-case">{Math.round(pm25)} µg/m³</span>
          </p>
        )}
      </div>
    </Card>
  );
}
