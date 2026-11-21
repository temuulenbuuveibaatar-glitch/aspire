"use client";

import { X } from "lucide-react";
import type { Lang } from "@/lib/lang";
import { isSpotifyId, isVideoId, type MediaAction } from "@/lib/tools/types";
import { Panel } from "@/components/v6/hud";

const TEXT: Record<Lang, { video: string; music: string; playlist: string; player: string; close: string }> = {
  mn: { video: "Видео", music: "Хөгжим", playlist: "Жагсаалт", player: "Тоглуулагч", close: "Хаах" },
  zh: { video: "视频", music: "音乐", playlist: "歌单", player: "播放器", close: "关闭" },
  en: { video: "Video", music: "Music", playlist: "Playlist", player: "Player", close: "Close" },
  ru: { video: "Видео", music: "Музыка", playlist: "Плейлист", player: "Плеер", close: "Закрыть" },
  de: { video: "Video", music: "Musik", playlist: "Playlist", player: "Player", close: "Schließen" },
};

/**
 * In-app player: YouTube (16:9, privacy-enhanced) or Spotify (compact 152px). Ids are re-checked here.
 * The player sits in an instrument panel: what it is and where it plays from in mono at the left of
 * the header, the close control at the right. `index`: the index printed at the right of the header.
 */
export function MediaCard({ action, lang, onClose, index }: { action: MediaAction; lang: Lang; onClose?: () => void; index?: string }) {
  const t = TEXT[lang] ?? TEXT.en;
  const video = action.type === "video";
  if (video ? !isVideoId(action.videoId) : !isSpotifyId(action.id) || !["track", "playlist"].includes(action.kind)) return null;
  const label = video ? t.video : action.kind === "playlist" ? t.playlist : t.music;
  const by = video ? action.channel : action.artist;
  const src = video
    ? `https://www.youtube-nocookie.com/embed/${action.videoId}?playsinline=1&rel=0&hl=${lang}`
    : `https://open.spotify.com/embed/${action.kind}/${action.id}?theme=0`;

  return (
    <Panel
      label={`${label} / ${video ? "YouTube" : "Spotify"}`}
      index={index}
      heading="h3"
      reveal
      aria-label={`${label}: ${action.title}`}
      className="cd-chat"
      action={
        onClose && (
          <button type="button" onClick={onClose} aria-label={t.close} className="press hud-btn" data-square>
            <X aria-hidden className="size-5" />
          </button>
        )
      }
    >
      <div className="min-w-0">
        <p className="cd-title cd-wipe">{action.title}</p>
        {by && <p className="cd-caption mt-1">{by}</p>}
      </div>
      <iframe
        src={src}
        title={`${t.player}: ${action.title}`}
        allow="autoplay; encrypted-media; picture-in-picture"
        allowFullScreen={video}
        loading="lazy"
        referrerPolicy="strict-origin-when-cross-origin"
        className={video ? "cd-player aspect-video" : "cd-player h-[152px]"}
      />
    </Panel>
  );
}
