"use client";

// The contents of the HUD's sheets: Menu, Settings, Connections, Memory and the first-open
// "Where are you?" prompt. The shell (Assistant.tsx) owns the state; these only render it.

import { SignOutButton } from "@clerk/nextjs";
import { Brain, Cable, Check, ChevronRight, Download, Languages, LoaderCircle, LocateFixed, LogOut, MapPin, Plus, Repeat, Settings, Sunrise, Trash2, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import { BotLinks } from "@/components/aspire/BotLinks";
import { DesktopLink } from "@/components/aspire/DesktopLink";
import { GmailConnect } from "@/components/aspire/GmailConnect";
import { dropPush, PushToggle } from "@/components/aspire/PushToggle";
import { speaks, type DisplayPrefs, type TextSize, type UnitsPref } from "@/lib/display-prefs";
import { applyActions } from "@/lib/device-store";
import { HTML_LANG, LANG_NAMES, LANGS, type Lang } from "@/lib/lang";
import { cleanCity } from "@/lib/state";
import type { DeviceContext, Title, VoiceStyle } from "@/lib/tools/types";
import { UI } from "@/lib/ui-text";
import { letterOf } from "@/components/v6/text";
import { positionRefused } from "@/lib/use-ambient";
import { cn } from "@/lib/utils";
import { isAllowedWebhook } from "@/lib/webhooks";

type T = (typeof UI)["en"];
type Update = (fn: (d: DeviceContext) => DeviceContext) => void;

/** Aspire Desktop releases (the helper the Desktop section pairs). */
export const DESKTOP_DOWNLOAD_URL = "https://github.com/temuulenbuuveibaatar-glitch/aspire/releases";

const setSetting = (update: Update, patch: NonNullable<DeviceContext["settings"]>) => update((d) => ({ ...d, settings: { ...d.settings, ...patch } }));

/* ---- first open: where are you? ---- */

/** onAllow resolves false when the browser refused or found no fix: say which here (the shell behind the
 * sheet is inert) and offer the city field straight away. The lookup can take seconds, so the button
 * shows that it is working and takes no second press meanwhile. */
export function WherePrompt({ t, onAllow, onCity, onLater }: { t: T; onAllow: () => Promise<boolean>; onCity: (city: string) => void; onLater: () => void }) {
  const [typing, setTyping] = useState(false);
  const [failed, setFailed] = useState<"refused" | "unknown" | null>(null);
  const [looking, setLooking] = useState(false);
  const allow = () => {
    if (looking) return;
    setLooking(true);
    setFailed(null);
    void onAllow().then((ok) => {
      setLooking(false);
      if (ok) return;
      // "Refused" only when the person or the browser said no; no fix in time is "Location unknown".
      setFailed(positionRefused() ? "refused" : "unknown");
      setTyping(true);
    });
  };
  return (
    <div className="flex flex-col gap-3">
      <p className="text-body text-ink">{t.hud.whereWhy}</p>
      {failed && (
        <p role="alert" className="text-body text-signal">
          {failed === "refused" ? t.hud.denied : t.hud.noLocation}
        </p>
      )}
      {/* aria-disabled, not disabled: a natively disabled button would drop focus out of the sheet. */}
      <button
        type="button"
        onClick={allow}
        aria-busy={looking || undefined}
        aria-disabled={looking || undefined}
        data-primary
        className={cn("hud-btn min-h-14 w-full", looking && "cursor-default opacity-60")}
      >
        {looking ? <LoaderCircle className="size-5 animate-spin still:animate-none" aria-hidden /> : <LocateFixed className="size-5" aria-hidden />}
        {t.hud.allow}
      </button>
      {typing ? (
        <CityField t={t} value="" onSave={onCity} autoFocus />
      ) : (
        <button type="button" onClick={() => setTyping(true)} className={rowBtn}>
          <MapPin className="size-5 shrink-0 text-ink-muted" aria-hidden />
          <span className="flex-1">{t.hud.setCity}</span>
          <ChevronRight className="size-5 shrink-0 text-ink-muted" aria-hidden />
        </button>
      )}
      <button type="button" onClick={onLater} data-muted className="hud-readout hud-rule min-h-12 self-center px-2 hover:text-ink">
        {t.hud.notNow}
      </button>
    </div>
  );
}

export function CityField({ t, value, onSave, autoFocus }: { t: T; value: string; onSave: (city: string) => void; autoFocus?: boolean }) {
  const [v, setV] = useState(value);
  const [saved, setSaved] = useState(false);
  return (
    <form
      className="flex gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(cleanCity(v));
        setSaved(true);
      }}
    >
      <label htmlFor="aspire-city" className="sr-only">
        {t.hud.myCity}
      </label>
      <input
        id="aspire-city"
        value={v}
        maxLength={80}
        autoComplete="address-level2"
        autoFocus={autoFocus}
        placeholder={t.hud.cityPlaceholder}
        onChange={(e) => {
          setV(e.target.value);
          setSaved(false);
        }}
        className="ms-input flex-1 text-body"
      />
      <button type="submit" className="hud-btn min-h-12 shrink-0">
        {saved && <Check className="size-5" aria-hidden />}
        {saved ? t.saved : t.save}
      </button>
      <span role="status" className="sr-only">
        {saved ? t.saved : ""}
      </span>
    </form>
  );
}

/* ---- menu ---- */

export function MenuBody({ t, onNewChat, onBriefing, open, onTranslate, translateLabel }: { t: T; onNewChat?: () => void; onBriefing: () => void; open: (s: "memory" | "connections" | "settings") => void; onTranslate?: () => void; translateLabel?: string }) {
  // Lettered in the order shown, so the letters never skip when there is no chat to start anew.
  const rows: [LucideIcon, string, () => void][] = [
    ...(onNewChat ? [[Plus, t.newChat, onNewChat] as [LucideIcon, string, () => void]] : []),
    [Sunrise, t.briefing, onBriefing],
    ...(onTranslate && translateLabel ? [[Languages, translateLabel, onTranslate] as [LucideIcon, string, () => void]] : []),
    [Brain, t.memory, () => open("memory")],
    [Cable, t.connections, () => open("connections")],
    [Settings, t.settings, () => open("settings")],
  ];
  return (
    <nav aria-label={t.menu} className="flex flex-col border-t border-hair">
      {rows.map(([icon, label, onClick], i) => (
        <MenuRow key={label} letter={letterOf(i)} icon={icon} label={label} onClick={onClick} />
      ))}
    </nav>
  );
}

/* ---- settings ---- */

export function SettingsBody(p: {
  t: T;
  lang: Lang;
  settings: NonNullable<DeviceContext["settings"]>;
  busy: boolean;
  prefs: DisplayPrefs;
  setPrefs: (patch: Partial<DisplayPrefs>) => void;
  update: Update;
  sample: (v: VoiceStyle) => void;
  chooseLang: (l: Lang) => void;
  /** May return the lookup's promise: the switch then shows that it is working until it settles. */
  setShareLocation: (on: boolean) => void | Promise<unknown>;
}) {
  const { t, settings, prefs, setPrefs, update } = p;
  // Turning the position on asks the browser, which can take 4 to 10 seconds: the switch says it is
  // working and takes no second press meanwhile (the same waiting state as the first-open prompt).
  const [locating, setLocating] = useState(false);
  const shareLocation = (on: boolean) => {
    if (locating) return;
    const wait = p.setShareLocation(on);
    if (!wait || typeof wait.then !== "function") return;
    setLocating(true);
    const done = () => setLocating(false);
    void wait.then(done, done);
  };
  const title: Title = settings.title ?? "mr";
  // Each choice group is named by the heading just above it (aria-labelledby), not a second copy of it.
  const id = useId();
  return (
    <>
      <Section title={t.voice} id={`${id}voice`}>
        {/* Spoken answers on/off: the same switch as the speaker button in the agent panel's header. Screen
            reader mode keeps Aspire's own voice off, so the switch shows off (and says why) while it is on. */}
        <div className="mb-4 border-t border-hair">
          <Toggle
            label={t.voiceReplies}
            help={prefs.screenReader ? t.voiceRepliesSr : t.voiceRepliesHelp}
            checked={speaks(prefs)}
            disabled={prefs.screenReader}
            t={t}
            onChange={(on) => setPrefs({ voice: on })}
          />
        </div>
        <div className="mb-4">
          <Toggle
            label={t.handsFree}
            help={t.handsFreeHelp}
            checked={prefs.handsFree}
            disabled={!speaks(prefs)}
            t={t}
            onChange={(on) => setPrefs({ handsFree: on })}
          />
        </div>
        <Choices labelledBy={`${id}voice`}>
          {(["jarvis", "friday"] as const).map((v) => (
            <Choice
              key={v}
              pressed={(settings.voice ?? "jarvis") === v}
              disabled={p.busy || !speaks(prefs)}
              onClick={() => {
                setSetting(update, { voice: v });
                p.sample(v);
              }}
            >
              {v === "jarvis" ? t.voiceJarvis : t.voiceFriday}
            </Choice>
          ))}
        </Choices>
        <div className="mt-4 border-t border-hair">
          <Toggle label={t.screenReaderMode} help={t.screenReaderHelp} checked={prefs.screenReader} t={t} onChange={(on) => setPrefs({ screenReader: on })} />
        </div>
      </Section>
      <Section title={t.address} id={`${id}address`}>
        <Choices labelledBy={`${id}address`}>
          {(["mr", "mrs", ""] as Title[]).map((v) => (
            <Choice key={v || "none"} pressed={title === v} onClick={() => setSetting(update, { title: v })}>
              {v === "mr" ? t.addressMr : v === "mrs" ? t.addressMrs : t.addressNone}
            </Choice>
          ))}
        </Choices>
      </Section>
      <Section title={t.location}>
        <div className="border-t border-hair">
          <Toggle label={t.useLocation} icon={LocateFixed} checked={settings.shareLocation === true} busy={locating} t={t} onChange={shareLocation} />
        </div>
        <h4 data-muted className="hud-readout mt-4 mb-2">
          {t.hud.myCity}
        </h4>
        <CityField t={t} value={settings.city ?? ""} onSave={(city) => setSetting(update, { city: city || undefined })} />
        <p className="mt-1 text-small text-ink-muted">{t.hud.cityHelp}</p>
      </Section>
      <Section title={t.reminders}>
        <PushToggle lang={p.lang} />
      </Section>
      <Section title={t.display}>
        <h4 id={`${id}size`} data-muted className="hud-readout mb-2">
          {t.textSize}
        </h4>
        <Choices labelledBy={`${id}size`}>
          {(
            [
              ["md", t.textNormal],
              ["lg", t.textLarge],
              ["xl", t.textLargest],
            ] as [TextSize, string][]
          ).map(([v, label]) => (
            <Choice key={v} pressed={prefs.textSize === v} onClick={() => setPrefs({ textSize: v })}>
              {label}
            </Choice>
          ))}
        </Choices>
        <div className="mt-4 flex flex-col border-t border-hair">
          <Toggle label={t.skyEffects} help={t.skyEffectsHelp} checked={prefs.skyEffects} t={t} onChange={(on) => setPrefs({ skyEffects: on })} />
          <Toggle label={t.calmMode} help={t.calmHelp} checked={prefs.calm} t={t} onChange={(on) => setPrefs({ calm: on })} />
        </div>
        <h4 id={`${id}units`} data-muted className="hud-readout mt-4 mb-2">
          {t.units}
        </h4>
        <Choices labelledBy={`${id}units`}>
          {(
            [
              ["auto", t.unitsAuto],
              ["metric", t.unitsMetric],
              ["imperial", t.unitsImperial],
            ] as [UnitsPref, string][]
          ).map(([v, label]) => (
            <Choice key={v} pressed={prefs.units === v} onClick={() => setPrefs({ units: v })}>
              {label}
            </Choice>
          ))}
        </Choices>
      </Section>
      <Section title={t.language} id={`${id}language`}>
        <Choices labelledBy={`${id}language`}>
          {LANGS.map((l) => (
            <Choice key={l} pressed={p.lang === l} onClick={() => { p.chooseLang(l); setPrefs({ homeLang: l }); }}>
              <span lang={HTML_LANG[l]}>{LANG_NAMES[l].native}</span>
            </Choice>
          ))}
        </Choices>
      </Section>
      <Section title={t.speakLang} id={`${id}speak`}>
        <Choices labelledBy={`${id}speak`}>
          <Choice pressed={prefs.speakLang === "auto"} onClick={() => setPrefs({ speakLang: "auto" })}>
            {t.speakAuto}
          </Choice>
          {LANGS.map((l) => (
            <Choice key={l} pressed={prefs.speakLang === l} onClick={() => setPrefs({ speakLang: l })}>
              <span lang={HTML_LANG[l]}>{LANG_NAMES[l].native}</span>
            </Choice>
          ))}
        </Choices>
        <p className="mt-2 text-small text-ink-muted">{t.speakHelp}</p>
      </Section>
      <DesktopLink lang={p.lang} />
      <p className="mt-3 text-small text-ink-muted">
        <a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer" className="hud-btn min-h-12 whitespace-normal py-2">
          <Download className="size-5 shrink-0" aria-hidden />
          {t.desktopDownload}
        </a>
        <span className="mt-2 block">{t.desktopDownloadHelp}</span>
      </p>
      <div className="mt-7 border-t border-hair pt-4">
        {/* Clerk awaits the button's onClick (dropPush) before signing out. */}
        <SignOutButton redirectUrl="/login">
          <button type="button" onClick={dropPush} className="hud-btn min-h-12">
            <LogOut className="size-5 shrink-0" aria-hidden />
            {t.signOut}
          </button>
        </SignOutButton>
      </div>
      <p className="mt-4 flex flex-wrap items-center gap-x-3">
        <Link href="/privacy" data-muted className="hud-readout hud-rule inline-flex min-h-12 items-center hover:text-ink">
          {t.privacy}
        </Link>
        <span aria-hidden className="text-ink-faint">
          ·
        </span>
        <Link href="/terms" data-muted className="hud-readout hud-rule inline-flex min-h-12 items-center hover:text-ink">
          {t.terms}
        </Link>
      </p>
    </>
  );
}

/* ---- connections ---- */

export function ConnectionsBody({ t, webhooks, update }: { t: T; webhooks: { discord?: string; slack?: string }; update: Update }) {
  const save = (kind: "discord" | "slack") => (v: string) =>
    update((d) => ({ ...d, settings: { ...d.settings, webhooks: { ...d.settings?.webhooks, [kind]: v || undefined } } }));
  return (
    <>
      <p className="text-body text-ink-muted">{t.alwaysOn}</p>
      <WebhookField label={t.discordWebhook} kind="discord" value={webhooks.discord ?? ""} t={t} onSave={save("discord")} />
      <WebhookField label={t.slackWebhook} kind="slack" value={webhooks.slack ?? ""} t={t} onSave={save("slack")} />
      <p className="mt-2 text-small text-ink-muted">{t.webhookHelp}</p>
      <Section title="Google">
        <GmailConnect t={t} />
      </Section>
      <Section title="Telegram · Discord · Slack">
        <BotLinks t={t} />
      </Section>
    </>
  );
}

/* ---- memory ---- */

export function MemoryBody({ t, lang, device, update }: { t: T; lang: Lang; device: DeviceContext; update: Update }) {
  const drop = (a: Parameters<typeof applyActions>[1][number]) => () => update((d) => applyActions(d, [a]));
  return (
    <>
      {/* The sheet is already titled Memory: this heading stays for screen readers and for focus, unseen. */}
      <Section title={t.memory} quiet>
        <List
          t={t}
          items={Object.entries(device.memory).map(([k, v]) => ({
            key: k,
            name: k,
            body: (
              <>
                <b className="font-semibold">{k}:</b> {v}
              </>
            ),
            remove: drop({ type: "forget", key: k }),
          }))}
        />
      </Section>
      <Section title={t.reminders}>
        <List
          t={t}
          items={device.reminders.map((r) => ({
            key: r.id,
            name: r.text,
            body: (
              <>
                <b className="inline-flex items-center gap-1.5 font-semibold">
                  {new Date(r.at).toLocaleString(HTML_LANG[lang], { weekday: "short", hour: "2-digit", minute: "2-digit" })}
                  {r.repeatDaily && (
                    <>
                      <Repeat className="size-4 text-ink-muted" aria-hidden />
                      <span className="sr-only">{t.daily}</span>
                    </>
                  )}
                </b>{" "}
                {r.text}
              </>
            ),
            remove: drop({ type: "cancel_reminder", id: r.id }),
          }))}
        />
      </Section>
      <Section title={t.routines}>
        <List
          t={t}
          items={(device.routines ?? []).map((r) => ({
            key: r.id,
            name: r.trigger,
            body: (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <b className="font-semibold">“{r.trigger}”</b>
                <ChevronRight className="size-4 shrink-0 text-ink-muted" aria-hidden />
                <span>{r.steps}</span>
              </span>
            ),
            remove: drop({ type: "delete_routine", id: r.id }),
          }))}
        />
      </Section>
      <Section title={t.learning}>
        <List
          t={t}
          items={(device.lessons ?? []).map((l) => ({
            key: l.id,
            body: (
              <>
                <b className="font-semibold">{l.topic}</b>
                {", "}
                {t.lessonLine
                  .replace("{level}", t.lessonLevel[l.level as keyof typeof t.lessonLevel] ?? String(l.level))
                  .replace("{step}", String(l.step))
                  .replace("{score}", String(l.score))}
              </>
            ),
          }))}
        />
      </Section>
    </>
  );
}

/* ---- small building blocks ---- */

// A hairline row: the line under it and the orange rule that grows from the left come from the kit.
const rowBtn = "hud-row ms-row text-body font-medium";

function MenuRow({ letter, icon: Icon, label, onClick }: { letter: string; icon: LucideIcon; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} data-shift className={rowBtn}>
      <span aria-hidden className="hud-letter w-6">
        {letter}.
      </span>
      <Icon className="size-5 shrink-0 text-ink-muted" aria-hidden />
      <span className="flex-1">{label}</span>
      <ChevronRight className="size-5 shrink-0 text-ink-muted" aria-hidden />
    </button>
  );
}

function Section({ title, id, quiet = false, children }: { title: string; id?: string; quiet?: boolean; children: React.ReactNode }) {
  return (
    <section className="mt-7 border-t border-hair pt-4 first:mt-0 first:border-t-0 first:pt-0">
      {/* tabIndex -1: where focus lands when the last row of a list is removed (shown to keyboard users). */}
      <h3 tabIndex={-1} id={id} className={cn("hud-label mb-3 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent", quiet && "sr-only focus-visible:not-sr-only")}>
        <span aria-hidden className="hud-slash">
          {"//"}
        </span>
        <span className="hud-label-text">{title}</span>
      </h3>
      {children}
    </section>
  );
}

/** A group named by its heading, so a screen reader says what the choices are for ("Text size, group"). */
function Choices({ labelledBy, children }: { labelledBy: string; children: React.ReactNode }) {
  return (
    <div role="group" aria-labelledby={labelledBy} className="flex flex-wrap gap-2">
      {children}
    </div>
  );
}

function Choice({ pressed, disabled, onClick, children }: { pressed: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  // aria-disabled, not disabled: a natively disabled button would blur to <body>, outside the modal.
  return (
    <button type="button" aria-pressed={pressed} aria-disabled={disabled || undefined} onClick={() => !disabled && onClick()} className="hud-btn ms-choice">
      {/* The tick, not only the orange edge, says which one is chosen. */}
      {pressed && <Check className="size-4 shrink-0" aria-hidden />}
      {children}
    </button>
  );
}

/** An on/off switch with the visible word, so colour is never the only cue. `busy`: the change is
 * being worked on (a position lookup), so the switch spins, says so, and takes no second press. */
function Toggle({ label, help, icon: Icon, checked, disabled, busy, t, onChange }: { label: string; help?: string; icon?: LucideIcon; checked: boolean; disabled?: boolean; busy?: boolean; t: T; onChange: (on: boolean) => void }) {
  const held = disabled || busy;
  return (
    // aria-disabled, not disabled: a natively disabled switch would drop focus out of the sheet.
    <button type="button" role="switch" aria-checked={checked} aria-busy={busy || undefined} aria-disabled={held || undefined} onClick={() => !held && onChange(!checked)} className={rowBtn}>
      {busy ? <LoaderCircle className="size-5 shrink-0 animate-spin text-ink-muted still:animate-none" aria-hidden /> : Icon && <Icon className="size-5 shrink-0 text-ink-muted" aria-hidden />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span>{label}</span>
        {help && <span className="text-small font-normal text-ink-muted">{help}</span>}
      </span>
      <span aria-hidden className="ms-state">
        {checked ? t.on : t.off}
      </span>
      <span aria-hidden className="ms-switch" />
    </button>
  );
}

/** A removed row takes its focused button with it: focus moves to the next row's (else the previous
 * row's) Remove first, or to the section heading when the list empties. */
function focusAfterRemove(button: HTMLElement) {
  const li = button.closest("li");
  const row = li?.nextElementSibling ?? li?.previousElementSibling;
  const target = row?.querySelector<HTMLElement>("button") ?? button.closest("section")?.querySelector<HTMLElement>("h3");
  target?.focus();
}

function List({ items, t }: { items: { key: string; name?: string; body: React.ReactNode; remove?: () => void }[]; t: T }) {
  if (!items.length) return <p className="text-body text-ink-muted">{t.nothingSaved}</p>;
  return (
    <ul className="border-t border-hair">
      {items.map((it) => (
        <li key={it.key} className="hud-row flex items-center gap-3 py-2 pl-1 text-body">
          <span className="min-w-0 flex-1">{it.body}</span>
          {it.remove && (
            <button
              type="button"
              onClick={(e) => {
                focusAfterRemove(e.currentTarget);
                it.remove?.();
              }}
              aria-label={it.name ? `${t.remove}: ${it.name}` : t.remove}
              title={t.remove}
              data-square
              className="hud-btn size-12 shrink-0 border-transparent text-ink-muted"
            >
              <Trash2 className="size-5" aria-hidden />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

function WebhookField({ label, kind, value, t, onSave }: { label: string; kind: "discord" | "slack"; value: string; t: T; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  const [saved, setSaved] = useState(false);
  const bad = v.trim() !== "" && !isAllowedWebhook(kind, v.trim());
  return (
    <div className="mt-4">
      <label data-muted className="hud-readout mb-2 block" htmlFor={`hook-${kind}`}>
        {label}
      </label>
      <div className="flex gap-2">
        <input
          id={`hook-${kind}`}
          type="url"
          inputMode="url"
          autoComplete="off"
          value={v}
          onChange={(e) => {
            setV(e.target.value);
            setSaved(false);
          }}
          placeholder={kind === "discord" ? "https://discord.com/api/webhooks/..." : "https://hooks.slack.com/services/..."}
          aria-invalid={bad}
          aria-describedby={bad ? `hook-${kind}-error` : undefined}
          className="ms-input flex-1 text-body"
        />
        <button
          type="button"
          disabled={bad}
          onClick={() => {
            onSave(v.trim());
            setSaved(true);
          }}
          className="hud-btn min-h-12 shrink-0"
        >
          {saved && <Check className="size-5" aria-hidden />}
          {saved ? t.saved : t.save}
        </button>
        <span role="status" className="sr-only">
          {saved ? t.saved : ""}
        </span>
      </div>
      {bad && (
        <p id={`hook-${kind}-error`} className="mt-1 text-small text-danger">
          {t.invalidLink}
        </p>
      )}
    </div>
  );
}
