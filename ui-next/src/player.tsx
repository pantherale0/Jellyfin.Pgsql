import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { h } from 'preact';
import { ArrowLeft02Icon, Backward02Icon, Book02Icon, Cancel01Icon, CaptionsIcon, Forward02Icon, FullScreenIcon, GoBackward10SecIcon, GoForward10SecIcon, ListIcon, Minimize01Icon, NextIcon, PauseIcon, PictureInPictureExitIcon, PictureInPictureIcon, PlayIcon, PreviousIcon, RepeatIcon, RepeatOne01Icon, Settings01Icon, ShuffleIcon, VolumeHighIcon, VolumeOffIcon } from '@hugeicons/core-free-icons';
import type Hls from 'hls.js';
import { itemPosition, mediaPosition, observePlaybackProgress, planHlsRecovery, type HlsRecoveryAttempts, type HlsRecoveryError, type MediaStreamInfo, type PlaybackProgressWatch, type PlaybackRenegotiationOptions } from './player-model';
import { JellyfinApi, peekCachedImage, releaseCachedImage, retainCachedImage } from './api';
import type { MediaItem } from './types';
import type { PlayerSource } from './remote-trailer';
import { PlaybackReporter } from './playback-report';
import type { PlaybackSessionSnapshot, PlaybackSessionTracker } from './playback-session';
import { isHlsUrl } from './live-model';
import { createHlsPlayerConfig, registerHlsManifestBufferPolicy } from './hls-buffer-policy';
import { adjacentEpisodes } from './catalog-model';
import { userMessage } from './ui-errors';
import { advance, AUTOPLAY_COUNTDOWN_SECONDS, currentItem, cycleRepeat, playQueue, previous as previousInQueue, queueable, syncQueue, toggleShuffle, upcoming, upNext, type PlayQueue, type RepeatMode } from './play-queue';
import { activeCue, adjacentChapterStart, chapterList, cueKey, currentChapterIndex, loadSegmentActions, pageHideStopDecision, playbackEndedAction, playbackStallFallback, rememberVersion, seekBarProgress, SEGMENT_LABELS, segmentDecision, skipPromptVisible, type Chapter, clampSeek, classifyPlayerKey, cueBox, describePlayMethod, describeTranscode, formatBitrate, initialAudioIndex, initialSubtitleIndex, pickTrickplay, planAudioSelection, planSubtitleSelection, playbackTitle, rangesOf, seasonLabel, seekBounds, sessionPlayMethod, streamKind, streamLabel, timelineCues, trickplayFrame, type HlsBufferPolicyInput, type PlaybackChoice, type PlaybackStallFallbackState, type PlayMethod, type SessionTranscodingInfo, type TimelineCue, type TrickplayLevel, type TrickplayPreview } from './player-model';
import { BITRATE_CHOICES, loadPlaybackPreferences, PLAYER_SPEEDS, savePlaybackPreferences } from './device-profile';
import { captionCss, loadCaptionStyle, primaryCueLine, SECONDARY_TRACK_LABEL } from './caption-style';
import { disableHostFullscreen, enableHostFullscreen, hasNativeShell, hideHostMediaSession, hostMediaSessionInfo, hostSupports, updateHostMediaSession, updateHostVolume } from './native-host';
import { t } from './i18n';

interface PlayerProps {
    source: PlayerSource;
    playbackSession: PlaybackSessionSnapshot | null;
    sessionOwner: Pick<PlaybackSessionTracker, 'isCurrent' | 'canRefresh' | 'claimLiveCleanup' | 'retainsLiveStream' | 'liveStreamFor' | 'markLiveReleased'>;
    api: JellyfinApi | null;
    tvClient: boolean;
    onBack: () => void;
    onError: () => void;
    onPlayItem: (item: MediaItem) => void;
    onPlaybackReported?: (itemId: string) => void;
    onRenegotiate?: (options: PlaybackRenegotiationOptions) => Promise<PlaybackChoice | null>;
}

type PlayerMenu = 'episodes' | 'chapters' | 'captions' | 'settings' | null;
interface PlayerMenuPosition { left: number; bottom: number; width: number; maxHeight: number }
type AspectFit = 'contain' | 'cover' | 'fill';

const BUFFERING_INDICATOR_DELAY_MS = 1200;
type PlayerBufferState = 'ready' | 'buffering' | 'reconnecting';

/** Hugeicons (MIT free pack) icon data plus a renderer so every player control uses one consistent stroke set. */
const PLAYER_ICONS = {
    back: ArrowLeft02Icon,
    chapters: Book02Icon,
    episodes: ListIcon,
    previous: PreviousIcon,
    next: NextIcon,
    'chapter-prev': Backward02Icon,
    'chapter-next': Forward02Icon,
    'rewind-10': GoBackward10SecIcon,
    'forward-10': GoForward10SecIcon,
    play: PlayIcon,
    pause: PauseIcon,
    shuffle: ShuffleIcon,
    repeat: RepeatIcon,
    'repeat-one': RepeatOne01Icon,
    captions: CaptionsIcon,
    'volume-high': VolumeHighIcon,
    'volume-mute': VolumeOffIcon,
    settings: Settings01Icon,
    pip: PictureInPictureIcon,
    'pip-exit': PictureInPictureExitIcon,
    fullscreen: FullScreenIcon,
    'fullscreen-exit': Minimize01Icon,
    close: Cancel01Icon
} as const;

type PlayerIconName = keyof typeof PLAYER_ICONS;

const PlayerIcon = ({ name, size = 24, class: className }: { name: PlayerIconName; size?: number; class?: string }) => (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" class={className ? `player-icon ${className}` : 'player-icon'} aria-hidden="true">
        {PLAYER_ICONS[name].map(([tag, attrs], index) => h(tag, { ...attrs, stroke: 'currentColor', strokeWidth: 1.5, key: String(attrs.key ?? index) }))}
    </svg>
);

const PLAYBACK_ERROR = t('Playback stopped because this browser could not play the stream.');
const NATIVE_HLS_FIRST_FRAME_TIMEOUT_MS = 2500;

/** Reporting state for one media load; a new URL gets a fresh object so the old stop report keeps its own position. */
interface MediaProgress { position: number; duration: number; pendingStart: number; offset: number; loaded: boolean; frozen: boolean }

function mediaProgress(playback: PlaybackChoice | null, item: MediaItem | null): MediaProgress {
    const offset = playback?.offsetSeconds || 0;
    const start = playback?.startSeconds || 0;
    return { position: offset + start, duration: item?.RunTimeTicks ? item.RunTimeTicks / 10_000_000 : 0, pendingStart: start, offset, loaded: false, frozen: false };
}

let nativeHlsSupport: boolean | undefined;

function canPlayNativeHls(): boolean {
    if (nativeHlsSupport !== undefined) return nativeHlsSupport;
    const video = document.createElement('video');
    const supports = (type: string) => Boolean(video.canPlayType && video.canPlayType(type).replace(/no/, ''));
    nativeHlsSupport = supports('application/vnd.apple.mpegurl') || supports('application/x-mpegURL');
    return nativeHlsSupport;
}
const cueBases = new WeakMap<TextTrackCue, { start: number; end: number }>();

/** hls.js destroy() is not guaranteed idempotent; live reopen and the HLS effect cleanup share instances. */
const destroyedHls = new WeakSet<Hls>();
function destroyHls(hls: Hls | null): void {
    if (hls && !destroyedHls.has(hls)) {
        destroyedHls.add(hls);
        hls.destroy();
    }
}

type InlineVideo = HTMLVideoElement & {
    webkitEnterFullscreen?: () => void;
    webkitSupportsFullscreen?: boolean;
    requestPictureInPicture?: () => Promise<unknown>;
};

type PipDocument = Document & { pictureInPictureEnabled?: boolean; pictureInPictureElement?: Element | null; exitPictureInPicture?: () => Promise<void> };

type FullscreenHost = HTMLElement & {
    webkitRequestFullscreen?: () => void;
    mozRequestFullScreen?: () => void;
};

type FullscreenDocument = Document & {
    webkitFullscreenElement?: Element | null;
    mozFullScreenElement?: Element | null;
    webkitExitFullscreen?: () => void;
    mozCancelFullScreen?: () => void;
};

type BrowserAudioTracks = { length: number; [index: number]: { enabled: boolean } };
type VideoMediaSessionDetails = { seekTime?: number; seekOffset?: number };
type VideoMediaSessionHandler = ((details: VideoMediaSessionDetails) => void) | null;
type VideoMediaSession = {
    metadata: unknown;
    playbackState: string;
    setActionHandler: (action: string, handler: VideoMediaSessionHandler) => void;
    setPositionState?: (state: { duration: number; position: number; playbackRate: number }) => void;
};

function currentFullscreenElement(): Element | null {
    const doc = document as FullscreenDocument;
    return document.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || null;
}

function requestStageFullscreen(root: HTMLElement) {
    const host = root as FullscreenHost;
    const request = root.requestFullscreen || host.webkitRequestFullscreen || host.mozRequestFullScreen;
    if (request) void request.call(root);
}

function exitStageFullscreen() {
    const doc = document as FullscreenDocument;
    if (document.exitFullscreen && document.fullscreenElement) void document.exitFullscreen();
    else if (doc.webkitExitFullscreen) doc.webkitExitFullscreen();
    else if (doc.mozCancelFullScreen) doc.mozCancelFullScreen();
}

function formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const remainder = total % 60;
    const padded = (value: number) => (value < 10 ? `0${value}` : String(value));
    if (hours > 0) return `${hours}:${padded(minutes)}:${padded(remainder)}`;
    return `${minutes}:${padded(remainder)}`;
}

function applySubtitleOffset(video: HTMLVideoElement, offset: number, primaryLine: number | 'auto' = 'auto') {
    for (let index = 0; index < video.textTracks.length; index++) {
        const track = video.textTracks[index];
        const cues = track.cues;
        if (!cues) continue;
        const line = track.label === SECONDARY_TRACK_LABEL ? 0 : primaryLine;
        for (let cueIndex = 0; cueIndex < cues.length; cueIndex++) {
            const cue = cues[cueIndex];
            if ('line' in cue) (cue as VTTCue).line = line;
            let base = cueBases.get(cue);
            if (!base) {
                base = { start: cue.startTime, end: cue.endTime };
                cueBases.set(cue, base);
            }
            const start = Math.max(0, base.start + offset);
            cue.startTime = start;
            cue.endTime = Math.max(start, base.end + offset);
        }
    }
}

function browserAudioTracks(video: HTMLVideoElement): BrowserAudioTracks | null {
    const tracks = (video as HTMLVideoElement & { audioTracks?: BrowserAudioTracks }).audioTracks;
    return tracks && tracks.length ? tracks : null;
}

function applyEmbeddedSubtitle(video: HTMLVideoElement, streams: MediaStreamInfo[], index: number): boolean {
    const generated = Array.from(video.querySelectorAll('track')).map(element => element.track);
    const embedded = Array.from(video.textTracks).filter(track => !generated.includes(track));
    const position = streams.filter(stream => streamKind(stream.Type) === 'subtitle' && stream.DeliveryMethod === 'Embed')
        .findIndex(stream => stream.Index === index);
    if (position < 0 || !embedded[position]) return false;
    Array.from(video.textTracks).forEach(track => { track.mode = 'disabled'; });
    embedded[position].mode = 'showing';
    return true;
}

function useCompactControls(tvClient: boolean): boolean {
    const query = '(max-width: 720px)';
    const [ compact, setCompact ] = useState(tvClient || (typeof window !== 'undefined' && window.matchMedia(query).matches));
    useEffect(() => {
        if (tvClient) {
            setCompact(true);
            return;
        }
        const media = window.matchMedia(query);
        const apply = () => setCompact(media.matches);
        apply();
        if (media.addEventListener) media.addEventListener('change', apply);
        else media.addListener(apply);
        return () => {
            if (media.removeEventListener) media.removeEventListener('change', apply);
            else media.removeListener(apply);
        };
    }, [ tvClient ]);
    return compact;
}

function EpisodeThumb({ api, item }: { api: JellyfinApi; item: MediaItem }) {
    const [ src, setSrc ] = useState('');
    const held = useRef('');
    useEffect(() => {
        const key = api.imageUrl(item, 'Primary', 160);
        if (!key) return;
        let active = true;
        const bag: { cancel?: () => void } = {};
        const apply = (url: string) => {
            if (!active || !url) return;
            if (held.current && held.current !== key) releaseCachedImage(held.current);
            held.current = key;
            retainCachedImage(key);
            setSrc(url);
        };
        const cached = peekCachedImage(key);
        if (cached) apply(cached);
        else void api.loadImage(item, 'Primary', 160, 90, bag).then(apply);
        return () => {
            active = false;
            bag.cancel?.();
            if (held.current) releaseCachedImage(held.current);
            held.current = '';
        };
    }, [ api, item.Id ]);
    return src ? <img src={src} alt="" /> : <span class="player-episode-fallback" aria-hidden="true" />;
}

const REPEAT_LABELS: Record<RepeatMode, string> = { off: t('Repeat off'), all: t('Repeat queue'), one: t('Repeat this title') };
const MOVIE_END_RECOMMENDATION_LIMIT = 4;

function PlayerEndRecommendationCard({ api, item, onPlay }: { api: JellyfinApi; item: MediaItem; onPlay: (item: MediaItem) => void }) {
    const imageKey = api.imageUrl(item, 'Primary', 480, 82);
    const [ imageUrl, setImageUrl ] = useState(() => imageKey ? peekCachedImage(imageKey) : '');
    const held = useRef('');
    useEffect(() => {
        let active = true;
        const bag: { cancel?: () => void } = {};
        const apply = (url: string) => {
            if (!active || !url) return;
            if (held.current && held.current !== imageKey) releaseCachedImage(held.current);
            held.current = imageKey;
            retainCachedImage(imageKey);
            setImageUrl(url);
        };
        if (imageKey) {
            const cached = peekCachedImage(imageKey);
            if (cached) apply(cached);
            else void api.loadImageUrl(imageKey, bag).then(apply);
        }
        return () => {
            active = false;
            bag.cancel?.();
            if (held.current) releaseCachedImage(held.current);
            held.current = '';
        };
    }, [ api, imageKey ]);

    return <button data-focusable="true" class="player-end-card" type="button" aria-label={t('Play {0}', item.Name)} onClick={() => onPlay(item)}>
        <span class="player-end-card-art">
            {imageUrl ? <img src={imageUrl} alt="" loading="lazy" decoding="async" onError={() => {
                if (held.current) releaseCachedImage(held.current);
                held.current = '';
                setImageUrl('');
            }} /> : <span class="player-end-card-fallback" aria-hidden="true">{item.Name.slice(0, 1).toUpperCase()}</span>}
        </span>
        <strong>{item.Name}</strong>
        <small>{[ item.ProductionYear, item.RunTimeTicks ? `${Math.round(item.RunTimeTicks / 600_000_000)} min` : '' ].filter(Boolean).join(' · ')}</small>
    </button>;
}

export function Player({ source, playbackSession, sessionOwner, api, tvClient, onBack, onError, onPlayItem, onPlaybackReported, onRenegotiate }: PlayerProps) {
    const remoteTrailer = source.kind === 'remote-trailer';
    const item = source.kind === 'library' ? source.item : null;
    const playback = source.kind === 'library' ? source.playback : null;
    const url = source.kind === 'library' ? source.playback.url : source.url;
    const rootRef = useRef<HTMLDivElement>(null);
    const videoRef = useRef<HTMLVideoElement>(null);
    const hlsRef = useRef<Hls | null>(null);
    const [ bufferState, setBufferStateValue ] = useState<PlayerBufferState>('buffering');
    const bufferStateRef = useRef<PlayerBufferState>('buffering');
    const progressWatchRef = useRef<PlaybackProgressWatch>({ lastPositionSeconds: 0, lastProgressAtMs: Date.now(), liveReopenAttempted: false });
    const progressWatchItemRef = useRef(item?.Id || '');
    const bufferingTimerRef = useRef<number | undefined>(undefined);
    const playbackStallFallbackRef = useRef<PlaybackStallFallbackState>({ confirmedAtMs: [], attempts: 0 });
    const reopenInFlightRef = useRef(false);
    const renegotiateRef = useRef<(options: PlaybackRenegotiationOptions, onFailure: (message: string) => void) => Promise<boolean>>(async () => false);
    const reopenLiveStreamRef = useRef<() => Promise<boolean>>(async () => false);
    const observeProgressRef = useRef<(video: HTMLVideoElement) => void>(() => undefined);
    const setBufferState = useCallback((next: PlayerBufferState) => {
        bufferStateRef.current = next;
        setBufferStateValue(next);
    }, []);
    const [ nativeHlsFallbackSession, setNativeHlsFallbackSession ] = useState<number | null>(null);
    const expectsVideoFrames = !playback?.streams.length || playback.streams.some(stream => streamKind(stream.Type) === 'video');
    const firstVideoFrameRef = useRef(false);
    const hlsPlayback = isHlsUrl(url) && (!canPlayNativeHls() || nativeHlsFallbackSession === playbackSession?.key);
    const engineRef = useRef<'pending' | 'native' | 'hlsjs' | 'failed'>(hlsPlayback ? 'pending' : 'native');
    const fallbackNativeHls = useCallback(() => {
        const sessionKey = playbackSession?.key;
        if (!isHlsUrl(url) || !sessionKey || engineRef.current !== 'native') return false;
        engineRef.current = 'pending';
        const video = videoRef.current;
        if (video) {
            video.pause();
            video.autoplay = !userPausedRef.current;
            video.removeAttribute('src');
            video.load();
        }
        setNativeHlsFallbackSession(sessionKey);
        setBufferState('buffering');
        return true;
    }, [ url, playbackSession?.key, setBufferState ]);
    const seekWrapRef = useRef<HTMLDivElement>(null);
    const hideTimer = useRef<number>();
    const clickTimer = useRef<number>();
    const lastPointer = useRef<{ x: number; y: number } | null>(null);
    const releaseRef = useRef<(() => void) | null>(null);
    const draggingRef = useRef(false);
    const holdingRef = useRef(false);
    const pausedRef = useRef(false);
    /** The user's latest play/pause intent; element pauses (recovery, source swaps) do not change it. */
    const userPausedRef = useRef(false);
    const osdRef = useRef(true);
    const menuRef = useRef<PlayerMenu>(null);
    const captionsButtonRef = useRef<HTMLButtonElement>(null);
    const settingsButtonRef = useRef<HTMLButtonElement>(null);
    const onBackRef = useRef(onBack);
    const onErrorRef = useRef(onError);
    const onPlayItemRef = useRef(onPlayItem);
    const mediaPreviousRef = useRef<(() => void) | null>(null);
    const mediaNextRef = useRef<(() => void) | null>(null);
    const mediaSeekToRef = useRef<(seconds: number) => void>(() => undefined);
    const mediaSeekByRef = useRef<(seconds: number) => void>(() => undefined);
    const onReportedRef = useRef(onPlaybackReported);
    const reporterRef = useRef<PlaybackReporter | null>(null);
    const audioIndexRef = useRef<number | null>(null);
    const subtitleIndexRef = useRef<number | null>(null);
    const mediaRef = useRef<MediaProgress>(mediaProgress(playback, item));
    const methodRef = useRef<PlayMethod>(playback?.method || 'DirectPlay');
    const onRenegotiateRef = useRef(onRenegotiate);
    const preferences = useRef(loadPlaybackPreferences()).current;
    const offsetRef = useRef(0);
    const aliveRef = useRef(true);
    const tvRef = useRef(tvClient);
    const [ currentTime, setCurrentTime ] = useState(0);
    const [ duration, setDuration ] = useState(0);
    const [ liveRanges, setLiveRanges ] = useState<Array<[number, number]>>([]);
    const [ bufferedRanges, setBufferedRanges ] = useState<Array<[number, number]>>([]);
    const [ paused, setPaused ] = useState(true);
    const [ muted, setMuted ] = useState(false);
    const [ volume, setVolume ] = useState(preferences.volume);
    const [ switching, setSwitching ] = useState(false);
    const [ diagnostics, setDiagnostics ] = useState<SessionTranscodingInfo | null>(null);
    const [ pip, setPip ] = useState(false);
    const [ osdOpen, setOsdOpen ] = useState(true);
    const [ fullscreen, setFullscreen ] = useState(false);
    const fullscreenSupported = useRef(hostSupports('fullscreenchange')).current;
    const [ playbackError, setPlaybackError ] = useState('');
    const [ menu, setMenu ] = useState<PlayerMenu>(null);
    const [ menuPosition, setMenuPosition ] = useState<PlayerMenuPosition | null>(null);
    const [ seasonList, setSeasonList ] = useState<MediaItem[]>([]);
    const [ episodesBySeason, setEpisodesBySeason ] = useState<Record<string, MediaItem[]>>({});
    const [ episodeState, setEpisodeState ] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
    const [ seasonId, setSeasonId ] = useState<string | undefined>(item?.SeasonId);
    const [ neighbours, setNeighbours ] = useState<{ previous: MediaItem | null; next: MediaItem | null }>({ previous: null, next: null });
    const [ queue, setQueue ] = useState<PlayQueue>(() => playQueue.get());
    const [ upNextCard, setUpNextCard ] = useState<{ item: MediaItem; queue: PlayQueue; source: 'queue' | 'episode'; remaining: number } | null>(null);
    const [ movieEndScreenItemId, setMovieEndScreenItemId ] = useState<string | null>(null);
    const [ movieEndRecommendations, setMovieEndRecommendations ] = useState<MediaItem[]>([]);
    const [ movieEndRecommendationState, setMovieEndRecommendationState ] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
    const movieEndScreenOpen = item?.Type === 'Movie' && movieEndScreenItemId === item.Id;
    const endedRef = useRef<() => void>(() => undefined);
    const upNextRef = useRef(false);
    const movieEndScreenOpenRef = useRef(false);
    const endScreenSessionRef = useRef(playbackSession?.key);
    const [ cues, setCues ] = useState<TimelineCue[]>([]);
    const [ chapters, setChapters ] = useState<Chapter[]>([]);
    const segmentActions = useRef(loadSegmentActions()).current;
    const skippedSegments = useRef(new Set<string>());
    const [ promptEntry, setPromptEntry ] = useState<{ key: string; at: number } | null>(null);
    const [ skipNote, setSkipNote ] = useState('');
    const captionStyle = useRef(loadCaptionStyle()).current;
    const cueLine = primaryCueLine(captionStyle);
    const [ secondaryIndex, setSecondaryIndex ] = useState<number | null>(null);
    const [ trickplay, setTrickplay ] = useState<TrickplayPreview | null>(null);
    const [ seekHover, setSeekHover ] = useState<{ time: number; x: number; width: number } | null>(null);
    const [ subtitleIndex, setSubtitleIndex ] = useState<number | null>(null);
    const [ subtitleOffset, setSubtitleOffset ] = useState(0);
    const [ subtitleNote, setSubtitleNote ] = useState('');
    const [ audioIndex, setAudioIndex ] = useState<number | null>(null);
    const [ audioNote, setAudioNote ] = useState('');
    const [ speed, setSpeed ] = useState(preferences.speed);
    const [ fit, setFit ] = useState<AspectFit>(preferences.fit);
    const compactControls = useCompactControls(tvClient);
    const focusable = osdOpen ? 'true' : undefined;
    const title = source.kind === 'remote-trailer' ? source.title : playbackTitle(item);
    const isEpisode = Boolean(item?.SeriesId || item?.Type === 'Episode');
    const visibleEpisodes = seasonId ? episodesBySeason[seasonId] || [] : [];
    const audioStreams = (playback?.streams || []).filter(stream => streamKind(stream.Type) === 'audio');
    const subtitleStreams = (playback?.streams || []).filter(stream => streamKind(stream.Type) === 'subtitle');
    const videoStream = (playback?.streams || []).find(stream => streamKind(stream.Type) === 'video');
    const selectedSubtitle = subtitleStreams.find(stream => stream.Index === subtitleIndex);
    const subtitlePlan = playback && subtitleIndex !== null ? planSubtitleSelection(subtitleIndex, playback.streams, playback.url) : null;
    const subtitleUrl = api && item && playback && selectedSubtitle && subtitlePlan?.action === 'track'
        ? api.subtitleUrl(item.Id, playback.mediaSourceId, selectedSubtitle.Index)
        : '';
    const mediaBounds = seekBounds(duration, liveRanges);
    const bounds = remoteTrailer ? { ...mediaBounds, live: false } : mediaBounds;
    const crossOrigin = api && typeof window !== 'undefined' && new URL(api.session.server).origin !== window.location.origin ? 'anonymous' : undefined;
    const pipSupported = typeof document !== 'undefined' && Boolean((document as PipDocument).pictureInPictureEnabled);
    const playMethod = sessionPlayMethod({ method: playback?.method || 'DirectPlay' }, diagnostics);
    const activeSegment = activeCue(cues, currentTime);
    const activeSegmentKey = activeSegment ? cueKey(activeSegment) : '';
    const segmentChoice = segmentDecision(activeSegment, segmentActions, skippedSegments.current);
    const skip = segmentChoice === 'prompt' ? activeSegment : null;
    const skipPromptShown = Boolean(skip && skipPromptVisible(promptEntry?.key === activeSegmentKey ? promptEntry.at : null, currentTime, osdOpen));
    const chapterIndex = currentChapterIndex(chapters, currentTime);
    const hoverChapter = seekHover && chapters.length ? chapters[currentChapterIndex(chapters, seekHover.time)] : undefined;
    const secondarySubtitle = subtitleStreams.find(stream => stream.Index === secondaryIndex && stream.IsTextSubtitleStream && stream.Index !== subtitleIndex);
    const secondaryUrl = api && item && playback && secondarySubtitle ? api.subtitleUrl(item.Id, playback.mediaSourceId, secondarySubtitle.Index) : '';
    const styledSubtitle = selectedSubtitle && /^(ass|ssa)$/i.test(selectedSubtitle.Codec || '') && subtitlePlan?.action === 'track';
    const hoverFrame = seekHover && trickplay ? trickplayFrame(trickplay.level, seekHover.time) : null;
    const hoverTile = hoverFrame && api && item && playback ? api.trickplayTileUrl(item.Id, trickplay?.level.Width || hoverFrame.width, hoverFrame.tileIndex, trickplay?.sourceId || playback.mediaSourceId) : '';
    const seekProgress = seekBarProgress(bounds, bufferedRanges, currentTime, mediaRef.current.offset);
    const refreshBufferedRanges = useCallback((video: HTMLVideoElement) => {
        const nextRanges = rangesOf(video.buffered);
        setBufferedRanges(current => {
            if (current.length !== nextRanges.length) return nextRanges;
            const unchanged = current.every((range, index) => {
                const next = nextRanges[index];
                return next !== undefined && range[0] === next[0] && range[1] === next[1];
            });
            return unchanged ? current : nextRanges;
        });
    }, []);
    onBackRef.current = onBack;
    onErrorRef.current = onError;
    onPlayItemRef.current = onPlayItem;
    upNextRef.current = Boolean(upNextCard);
    movieEndScreenOpenRef.current = movieEndScreenOpen;
    const queueCurrent = currentItem(queue)?.Id === item?.Id ? currentItem(queue) : null;
    const queueNext = queueCurrent ? advance(queue, true) : null;
    const queuePrevious = queueCurrent ? previousInQueue(queue) : null;
    const playQueued = (step: { queue: PlayQueue; item: MediaItem } | null) => {
        if (!step) return;
        playQueue.set(step.queue);
        setUpNextCard(null);
        onPlayItemRef.current(step.item.Id === item?.Id ? { ...step.item, UserData: { ...step.item.UserData, PlaybackPositionTicks: 0 } } : step.item);
    };
    const restartMovie = () => {
        if (!item) return;
        setMovieEndScreenItemId(null);
        setMovieEndRecommendations([]);
        setMovieEndRecommendationState('idle');
        onPlayItemRef.current({ ...item, UserData: { ...item.UserData, PlaybackPositionTicks: 0 } });
    };
    const clearHideTimer = () => {
        if (hideTimer.current) {
            window.clearTimeout(hideTimer.current);
            hideTimer.current = undefined;
        }
    };
    endedRef.current = () => {
        if (remoteTrailer) {
            onBackRef.current();
            return;
        }
        const next = upNext(playQueue.get(), { autoplay: api?.session.user.Configuration?.EnableNextEpisodeAutoPlay, nextEpisode: neighbours.next, current: item });
        if (next) {
            setUpNextCard({ ...next, remaining: AUTOPLAY_COUNTDOWN_SECONDS });
            return;
        }
        if (item?.Type !== 'Movie') return;
        clearHideTimer();
        if (clickTimer.current) {
            window.clearTimeout(clickTimer.current);
            clickTimer.current = undefined;
        }
        setPaused(true);
        pausedRef.current = true;
        setOsdOpen(false);
        osdRef.current = false;
        setMovieEndScreenItemId(item.Id);
        setMovieEndRecommendations([]);
        setMovieEndRecommendationState('loading');
    };
    onReportedRef.current = onPlaybackReported;
    onRenegotiateRef.current = onRenegotiate;
    methodRef.current = playMethod;
    audioIndexRef.current = audioIndex;
    subtitleIndexRef.current = subtitleIndex;
    tvRef.current = tvClient;
    pausedRef.current = paused;
    const clearBufferingTimer = () => {
        if (bufferingTimerRef.current === undefined) return;
        window.clearTimeout(bufferingTimerRef.current);
        bufferingTimerRef.current = undefined;
    };
    const showConfirmedBuffering = () => {
        clearBufferingTimer();
        if (bufferStateRef.current !== 'ready') return;
        setBufferState('buffering');
        const fallback = playbackStallFallback(
            playbackStallFallbackRef.current,
            Date.now(),
            playback?.maxBitrate,
            playback?.bitrate,
            BITRATE_CHOICES.map(choice => choice.value)
        );
        playbackStallFallbackRef.current = fallback.state;
        if (fallback.maxBitrate !== undefined) {
            // TV browsers cannot decode a forced 4K H.264 transcode, so on TV engines the
            // automatic fallback only lowers the bitrate and lets the server pick a decodable stream.
            void renegotiateRef.current(
                tvRef.current ? { maxBitrate: fallback.maxBitrate } : { forceTranscode: true, maxBitrate: fallback.maxBitrate },
                message => setPlaybackError(message)
            );
        }
    };
    const scheduleBufferingIndicator = () => {
        if (bufferStateRef.current !== 'ready' || bufferingTimerRef.current !== undefined) return;
        const delayMs = playback?.isLive || item?.Type === 'TvChannel' ? 3_000 : BUFFERING_INDICATOR_DELAY_MS;
        bufferingTimerRef.current = window.setTimeout(() => {
            bufferingTimerRef.current = undefined;
            if (videoRef.current?.paused || bufferStateRef.current !== 'ready') return;
            showConfirmedBuffering();
        }, delayMs);
    };
    observeProgressRef.current = video => {
        if (reopenInFlightRef.current) return;
        const previous = progressWatchRef.current;
        const progressed = video.currentTime > previous.lastPositionSeconds + 0.05;
        const decision = observePlaybackProgress(previous, {
            currentTime: video.currentTime,
            nowMs: Date.now(),
            paused: video.paused || document.hidden,
            seeking: video.seeking,
            isLive: Boolean(playback?.isLive || item?.Type === 'TvChannel')
        });
        progressWatchRef.current = decision.watch;
        if (video.paused || video.seeking) {
            clearBufferingTimer();
            if (bufferStateRef.current !== 'reconnecting') setBufferState('ready');
            return;
        }
        if (progressed) {
            clearBufferingTimer();
            setBufferState('ready');
        } else if (decision.buffering) scheduleBufferingIndicator();
        if (decision.recoveryFailed && bufferStateRef.current !== 'ready') {
            setBufferState('ready');
            setPlaybackError(t('Live TV stopped advancing after reconnecting.'));
            reporterRef.current?.stop(true);
        }
        if (decision.reopenLiveStream) void reopenLiveStreamRef.current();
    };
    osdRef.current = osdOpen;
    offsetRef.current = subtitleOffset;

    const reveal = () => {
        if (movieEndScreenOpenRef.current) {
            clearHideTimer();
            return;
        }
        if (!osdRef.current) {
            setOsdOpen(true);
            osdRef.current = true;
        }
        clearHideTimer();
        if (!pausedRef.current && !holdingRef.current && !menuRef.current) {
            hideTimer.current = window.setTimeout(() => {
                setOsdOpen(false);
                osdRef.current = false;
                const active = document.activeElement;
                if (active instanceof HTMLElement && rootRef.current?.contains(active)) rootRef.current.focus();
            }, 3000);
        }
    };

    const hideOsd = () => {
        clearHideTimer();
        setOsdOpen(false);
        osdRef.current = false;
        const active = document.activeElement;
        if (active instanceof HTMLElement && rootRef.current?.contains(active)) rootRef.current.focus();
    };

    const chooseMenu = (next: PlayerMenu) => {
        const value = menuRef.current === next ? null : next;
        menuRef.current = value;
        setMenu(value);
        reveal();
    };

    useLayoutEffect(() => {
        const anchor = menu === 'captions' ? captionsButtonRef.current : menu === 'settings' ? settingsButtonRef.current : null;
        if (!anchor) {
            setMenuPosition(null);
            return;
        }
        const updatePosition = () => {
            const bounds = anchor.getBoundingClientRect();
            const margin = 16;
            const viewportWidth = window.innerWidth;
            const width = Math.min(320, viewportWidth * .78, Math.max(0, viewportWidth - margin * 2));
            const left = Math.max(margin, Math.min(bounds.right - width, viewportWidth - width - margin));
            const maxHeight = Math.max(0, Math.min(420, window.innerHeight * .52, bounds.top - margin));
            setMenuPosition({ left, bottom: window.innerHeight - bounds.top + 6, width, maxHeight });
        };
        updatePosition();
        window.addEventListener('resize', updatePosition);
        window.visualViewport?.addEventListener('resize', updatePosition);
        return () => {
            window.removeEventListener('resize', updatePosition);
            window.visualViewport?.removeEventListener('resize', updatePosition);
        };
    }, [ menu ]);

    const closeMenu = () => {
        menuRef.current = null;
        setMenu(null);
        reveal();
    };

    const withVideo = (apply: (video: HTMLVideoElement) => void) => {
        const video = videoRef.current;
        if (video) apply(video);
    };

    const togglePlay = () => {
        if (reopenInFlightRef.current) return;
        withVideo(video => {
            if (video.paused) {
                userPausedRef.current = false;
                void video.play().catch(() => undefined);
            } else {
                userPausedRef.current = true;
                setBufferState('ready');
                video.pause();
            }
        });
        reveal();
    };

    const rememberPosition = (video: HTMLVideoElement) => {
        const media = mediaRef.current;
        if (media.frozen || media.pendingStart > 0 || video.readyState === 0) return;
        const seconds = video.currentTime || 0;
        if (Number.isFinite(seconds) && seconds >= 0) media.position = itemPosition(seconds, media.offset);
        if (Number.isFinite(video.duration) && video.duration > 0) media.duration = media.offset + video.duration;
    };

    const applyStartPosition = (video: HTMLVideoElement): boolean => {
        const media = mediaRef.current;
        if (playback?.isLive || item?.Type === 'TvChannel') {
            media.pendingStart = 0;
            return true;
        }
        if (media.pendingStart <= 0) return true;
        const window = seekBounds(video.duration, rangesOf(video.seekable));
        if (!window.seekable) return false;
        const target = clampSeek(media.pendingStart, window);
        try { video.currentTime = target; } catch (_error) { return false; }
        media.pendingStart = 0;
        media.position = itemPosition(target, media.offset);
        setCurrentTime(media.position);
        return true;
    };

    const seekTo = (seconds: number) => {
        if (seconds < mediaRef.current.offset && onRenegotiateRef.current) {
            void renegotiate({ startTicks: Math.round(Math.max(0, seconds) * 10_000_000) }, message => setPlaybackError(message));
            return;
        }
        withVideo(video => {
            const next = clampSeek(mediaPosition(seconds, mediaRef.current.offset), seekBounds(video.duration, rangesOf(video.seekable)));
            video.currentTime = next;
            rememberPosition(video);
            setCurrentTime(itemPosition(next, mediaRef.current.offset));
        });
        reveal();
    };

    const renegotiate = async (options: PlaybackRenegotiationOptions, onFailure: (message: string) => void): Promise<boolean> => {
        const request = onRenegotiateRef.current;
        if (!request || !playback) {
            clearBufferingTimer();
            setBufferState('ready');
            onFailure(t('This player cannot request a new stream here.'));
            return false;
        }
        const position = mediaRef.current.position;
        clearBufferingTimer();
        setSwitching(true);
        setBufferState(options.reopenLiveStream ? 'reconnecting' : 'buffering');
        try {
            const result = await request({
                startTicks: Math.round(position * 10_000_000),
                audioStreamIndex: audioIndexRef.current,
                subtitleStreamIndex: subtitleIndexRef.current ?? -1,
                maxBitrate: playback.maxBitrate,
                mediaSourceId: playback.mediaSourceId,
                ...options
            });
            if (!result) setBufferState('ready');
            return Boolean(result);
        } catch (cause) {
            setBufferState('ready');
            if (aliveRef.current) onFailure(userMessage(cause, t('The server could not prepare a new stream.')));
            return false;
        } finally {
            if (aliveRef.current) setSwitching(false);
        }
    };
    renegotiateRef.current = renegotiate;

    reopenLiveStreamRef.current = async () => {
        if (reopenInFlightRef.current) return false;
        if (!api || !(playback?.isLive || item?.Type === 'TvChannel') || !playbackSession) {
            clearBufferingTimer();
            setBufferState('ready');
            setPlaybackError(t('The live stream could not be reopened.'));
            return false;
        }
        reopenInFlightRef.current = true;
        progressWatchRef.current = {
            ...progressWatchRef.current,
            lastPositionSeconds: videoRef.current?.currentTime || 0,
            lastProgressAtMs: Date.now(),
            liveReopenAttempted: true
        };
        clearBufferingTimer();
        setBufferState('reconnecting');
        destroyHls(hlsRef.current);
        hlsRef.current = null;
        videoRef.current?.pause();
        try {
            await reporterRef.current?.stopAsync(false);
            if (!aliveRef.current || !sessionOwner.isCurrent(playbackSession)) {
                setBufferState('ready');
                return false;
            }

            const liveStreamId = sessionOwner.liveStreamFor(playbackSession);
            if (liveStreamId) {
                const closed = await api.closeLiveStream(liveStreamId);
                if (!closed) {
                    setBufferState('ready');
                    setPlaybackError(t('The previous Live TV stream could not be closed.'));
                    return false;
                }
                sessionOwner.markLiveReleased(playbackSession);
            }

            let failureReported = false;
            const reopened = await renegotiateRef.current({ startTicks: 0, reopenLiveStream: true }, message => {
                failureReported = true;
                setPlaybackError(message);
            });
            if (!reopened && aliveRef.current) {
                setBufferState('ready');
                if (!failureReported) setPlaybackError(t('The live stream did not resume after reconnecting.'));
            }
            return reopened;
        } catch (error) {
            if (aliveRef.current) {
                setBufferState('ready');
                setPlaybackError(userMessage(error, t('The live stream could not be reopened.')));
            }
            return false;
        } finally {
            reopenInFlightRef.current = false;
        }
    };

    const seekBy = (delta: number) => {
        withVideo(video => seekTo(itemPosition(video.currentTime, mediaRef.current.offset) + delta));
    };
    mediaSeekToRef.current = seekTo;
    mediaSeekByRef.current = seekBy;
    mediaPreviousRef.current = queueCurrent
        ? queuePrevious ? () => playQueued(queuePrevious) : null
        : neighbours.previous ? () => onPlayItemRef.current(neighbours.previous!) : null;
    mediaNextRef.current = queueCurrent
        ? queueNext ? () => playQueued(queueNext) : null
        : neighbours.next ? () => onPlayItemRef.current(neighbours.next!) : null;

    const setPlayerVolume = (nextVolume: number, nextMuted = false) => {
        const clamped = Math.min(1, Math.max(0, nextVolume));
        withVideo(video => {
            video.volume = clamped;
            video.muted = nextMuted || clamped === 0;
            setVolume(video.volume);
            setMuted(video.muted);
        });
        reveal();
    };

    const toggleMute = () => {
        withVideo(video => {
            video.muted = !video.muted;
            setMuted(video.muted);
        });
        reveal();
    };

    const toggleFullscreen = () => {
        const root = rootRef.current;
        if (!root || !fullscreenSupported) return;
        const host = root as FullscreenHost;
        const video = videoRef.current as InlineVideo | null;
        if (currentFullscreenElement() === root) exitStageFullscreen();
        else if (!root.requestFullscreen && !host.webkitRequestFullscreen && !host.mozRequestFullScreen && video?.webkitEnterFullscreen) video.webkitEnterFullscreen();
        else requestStageFullscreen(root);
        reveal();
    };

    const togglePictureInPicture = () => {
        const doc = document as PipDocument;
        const video = videoRef.current as InlineVideo | null;
        if (doc.pictureInPictureElement) void doc.exitPictureInPicture?.().catch(() => undefined);
        else void video?.requestPictureInPicture?.().catch(() => undefined);
        reveal();
    };

    const choosePreference = (change: Parameters<typeof savePlaybackPreferences>[0]) => { savePlaybackPreferences(change); };

    const placeSeekHover = (clientX: number, time: number) => {
        const rect = seekWrapRef.current?.getBoundingClientRect();
        if (!rect) return;
        setSeekHover({ time, x: clientX - rect.left, width: rect.width });
    };

    const placeSeekHoverAt = (clientX: number) => {
        const rect = seekWrapRef.current?.getBoundingClientRect();
        if (!rect || !rect.width) return;
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        if (!bounds.seekable) return;
        placeSeekHover(clientX, bounds.start + ratio * (bounds.end - bounds.start));
    };

    const selectAudio = (index: number) => {
        const video = videoRef.current;
        if (!video || !playback || switching) return;
        const tracks = browserAudioTracks(video);
        const plan = planAudioSelection(index, audioIndex, playback.streams, tracks?.length || 0, methodRef.current);
        reveal();
        if (plan.action === 'none') return;
        if (plan.action === 'switch' && tracks) {
            for (let trackIndex = 0; trackIndex < tracks.length; trackIndex++) tracks[trackIndex].enabled = trackIndex === plan.trackPosition;
            if (tracks[plan.trackPosition]?.enabled) {
                setAudioIndex(index);
                setAudioNote('');
                return;
            }
        }
        setAudioNote(t('Switching audio track…'));
        void renegotiate({ audioStreamIndex: index }, message => setAudioNote(t('Audio track was not changed. {0}', message))).then(ok => { if (ok && aliveRef.current) setAudioNote(''); });
    };

    const selectSubtitle = (index: number | null) => {
        if (!playback || switching) return;
        const plan = planSubtitleSelection(index, playback.streams, playback.url);
        reveal();
        if (plan.action === 'none') return;
        setSubtitleNote('');
        if (plan.action === 'track') { setSubtitleIndex(plan.index); return; }
        if (plan.action === 'off') {
            withVideo(video => Array.from(video.textTracks).forEach(track => { track.mode = 'disabled'; }));
            setSecondaryIndex(null);
            setSubtitleIndex(null);
            return;
        }
        if (plan.action === 'embedded') {
            const video = videoRef.current;
            if (video && applyEmbeddedSubtitle(video, playback.streams, plan.index)) { setSubtitleIndex(plan.index); return; }
            void renegotiate({ subtitleStreamIndex: plan.index, forceTranscode: true }, message => setSubtitleNote(message));
            return;
        }
        setSubtitleNote(plan.subtitleStreamIndex < 0 ? t('Removing burned-in subtitles…') : t('Preparing subtitles on the server…'));
        void renegotiate({ subtitleStreamIndex: plan.subtitleStreamIndex }, message => setSubtitleNote(t('Subtitles were not changed. {0}', message))).then(ok => { if (ok && aliveRef.current) setSubtitleNote(''); });
    };

    const shiftSubtitles = (delta: number) => {
        const next = Math.min(10, Math.max(-10, Math.round((subtitleOffset + delta) * 10) / 10));
        setSubtitleOffset(next);
        offsetRef.current = next;
        withVideo(video => applySubtitleOffset(video, next - mediaRef.current.offset, cueLine));
        reveal();
    };

    useEffect(() => {
        aliveRef.current = true;
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        rootRef.current?.focus();
        const video = videoRef.current;
        return () => {
            aliveRef.current = false;
            document.body.style.overflow = previousOverflow;
            clearHideTimer();
            if (clickTimer.current) window.clearTimeout(clickTimer.current);
            if (releaseRef.current) {
                window.removeEventListener('pointerup', releaseRef.current);
                window.removeEventListener('pointercancel', releaseRef.current);
                window.removeEventListener('mouseup', releaseRef.current);
            }
            if (bufferingTimerRef.current !== undefined) {
                window.clearTimeout(bufferingTimerRef.current);
                bufferingTimerRef.current = undefined;
            }
            if (currentFullscreenElement() === rootRef.current) exitStageFullscreen();
            if (video) {
                rememberPosition(video);
                reporterRef.current?.stop();
                destroyHls(hlsRef.current);
                hlsRef.current = null;
                video.pause();
                video.removeAttribute('src');
                video.load();
            }
        };
    }, []);

    useLayoutEffect(() => {
        engineRef.current = hlsPlayback ? 'pending' : 'native';
        firstVideoFrameRef.current = false;
        mediaRef.current = mediaProgress(playback, item);
        const itemChanged = progressWatchItemRef.current !== (item?.Id || '');
        progressWatchItemRef.current = item?.Id || '';
        // A new title is an explicit play choice; a same-item swap (track/quality change,
        // stall fallback) keeps the user's pause, and the next source autoplays accordingly.
        if (itemChanged) userPausedRef.current = false;
        const video = videoRef.current;
        if (video) {
            video.autoplay = !userPausedRef.current;
            if (userPausedRef.current) video.pause();
        }
        clearBufferingTimer();
        if (itemChanged) {
            playbackStallFallbackRef.current = { confirmedAtMs: [], attempts: 0 };
        }
        progressWatchRef.current = {
            lastPositionSeconds: videoRef.current?.currentTime || 0,
            lastProgressAtMs: Date.now(),
            liveReopenAttempted: itemChanged ? false : progressWatchRef.current.liveReopenAttempted
        };
        setBufferState('buffering');
        setCurrentTime(mediaRef.current.position);
        setDuration(0);
        setLiveRanges([]);
        setBufferedRanges([]);
        setDiagnostics(null);
        setPlaybackError('');
        setSeekHover(null);
        closeMenu();
    }, [ url, playbackSession?.key, item?.Id, setBufferState ]);

    useEffect(() => {
        const video = videoRef.current;
        if (!video || !hlsPlayback) return;
        let cancelled = false;
        let hls: Hls | null = null;
        engineRef.current = 'pending';
        video.removeAttribute('src');
        const fail = () => {
            if (cancelled || !aliveRef.current) return;
            engineRef.current = 'failed';
            clearBufferingTimer();
            reporterRef.current?.stop(true);
            destroyHls(hls);
            if (hlsRef.current === hls) hlsRef.current = null;
            hls = null;
            video.pause();
            setBufferState('ready');
            setPlaybackError(PLAYBACK_ERROR);
            onErrorRef.current();
        };
        void import('hls.js').then(module => {
            if (cancelled) return;
            const Hls = module.default;
            if (!Hls.isSupported()) {
                fail();
                return;
            }
            const bufferPolicyInput: HlsBufferPolicyInput = {
                deviceMemoryGiB: Reflect.get(navigator, 'deviceMemory'),
                sourceBitrate: playback?.bitrate,
                maxBitrate: playback?.maxBitrate,
                isLive: Boolean(playback?.isLive || item?.Type === 'TvChannel')
            };
            const instance = new Hls(createHlsPlayerConfig(
                bufferPolicyInput,
                mediaRef.current.pendingStart > 0 ? mediaRef.current.pendingStart : -1
            ));
            const recoveryAttempts: HlsRecoveryAttempts = { networkRetries: 0, mediaRetries: 0 };
            hls = instance;
            hlsRef.current = instance;
            engineRef.current = 'hlsjs';
            instance.on(Hls.Events.FRAG_BUFFERED, () => {
                if (!cancelled) refreshBufferedRanges(video);
            });
            instance.on(Hls.Events.ERROR, (_event, data) => {
                if (cancelled || !aliveRef.current || reopenInFlightRef.current) return;
                if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR && !video.paused) scheduleBufferingIndicator();
                const kind = data.type === Hls.ErrorTypes.NETWORK_ERROR
                    ? 'network'
                    : data.type === Hls.ErrorTypes.MEDIA_ERROR ? 'media' : 'other';
                const decision = planHlsRecovery({ fatal: data.fatal, kind, responseCode: data.response?.code }, recoveryAttempts, Boolean(playback?.isLive || item?.Type === 'TvChannel'), progressWatchRef.current.liveReopenAttempted);
                recoveryAttempts.networkRetries = decision.attempts.networkRetries;
                recoveryAttempts.mediaRetries = decision.attempts.mediaRetries;
                switch (decision.action) {
                case 'ignore':
                    return;
                case 'start-load':
                    setBufferState('reconnecting');
                    instance.startLoad();
                    return;
                case 'recover-media':
                    setBufferState('reconnecting');
                    instance.recoverMediaError();
                    return;
                case 'swap-audio-codec':
                    setBufferState('reconnecting');
                    instance.swapAudioCodec();
                    instance.recoverMediaError();
                    return;
                case 'reopen-live':
                    progressWatchRef.current = { ...progressWatchRef.current, liveReopenAttempted: true };
                    void reopenLiveStreamRef.current();
                    return;
                case 'fail':
                    fail();
                    return;
                default: {
                    const exhaustive: never = decision.action;
                    return exhaustive;
                }
                }
            });
            registerHlsManifestBufferPolicy(instance.config, listener => {
                instance.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
                    if (!cancelled) listener(data.levels);
                });
            }, bufferPolicyInput);
            instance.on(Hls.Events.MANIFEST_PARSED, () => {
                if (cancelled) return;
                // Respect the user's pause: a paused renegotiation must not auto-resume, and
                // pausing during the initial load cancels the auto start.
                if (userPausedRef.current) return;
                void video.play().catch(error => {
                    if (cancelled || !aliveRef.current) return;
                    setBufferState('ready');
                    if (typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError') return;
                    setPlaybackError(userMessage(error, t('Playback could not start. Select Play to try again.')));
                });
            });
            instance.loadSource(url);
            instance.attachMedia(video);
        }).catch(() => fail());
        return () => {
            cancelled = true;
            destroyHls(hls);
            if (hlsRef.current === hls) hlsRef.current = null;
        };
    }, [ url, hlsPlayback, playbackSession?.key, playback?.isLive, playback?.bitrate, playback?.maxBitrate, item?.Type, refreshBufferedRanges, setBufferState ]);

    useEffect(() => {
        const video = videoRef.current;
        if (!video || !isHlsUrl(url)) return;
        if (!expectsVideoFrames) {
            firstVideoFrameRef.current = true;
            return;
        }

        let firstFrameSeen = false;
        let frameCallbackId: number | undefined;
        let fallbackTimer: number | undefined;
        const onFirstFrame = () => {
            if (firstFrameSeen) return;
            firstFrameSeen = true;
            firstVideoFrameRef.current = true;
            if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
            if (aliveRef.current && bufferStateRef.current !== 'reconnecting') setBufferState('ready');
        };

        if (typeof video.requestVideoFrameCallback === 'function') {
            frameCallbackId = video.requestVideoFrameCallback(onFirstFrame);
        } else {
            video.addEventListener('loadeddata', onFirstFrame);
        }

        if (!hlsPlayback && canPlayNativeHls()) {
            fallbackTimer = window.setTimeout(() => {
                fallbackTimer = undefined;
                if (!firstFrameSeen) fallbackNativeHls();
            }, NATIVE_HLS_FIRST_FRAME_TIMEOUT_MS);
        }

        return () => {
            if (frameCallbackId !== undefined) video.cancelVideoFrameCallback(frameCallbackId);
            video.removeEventListener('loadeddata', onFirstFrame);
            if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
        };
    }, [ url, hlsPlayback, playbackSession?.key, expectsVideoFrames, fallbackNativeHls, setBufferState ]);

    useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        const timer = window.setInterval(() => observeProgressRef.current(video), 1000);
        return () => window.clearInterval(timer);
    }, [ url, playbackSession?.key ]);

    useEffect(() => {
        const video = videoRef.current;
        const client = api;
        const session = playbackSession;
        const owner = sessionOwner;
        if (!client || !item?.Id || !video || !session || !owner || !owner.isCurrent(session)) return;
        const startedAtMs = Date.now();
        const aspectRatio = (playback?.streams || []).find(stream => streamKind(stream.Type) === 'video')?.AspectRatio;
        const itemId = session.itemId;
        const media = mediaRef.current;
        const liveStreamId = session.liveStreamId;
        const isLivePlayback = Boolean(playback?.isLive || item?.Type === 'TvChannel');
        const onReported = onReportedRef.current;
        let reportAudio = playback ? initialAudioIndex(playback) : null;
        let reportSubtitle = playback ? initialSubtitleIndex(playback) : null;
        let reportMethod = playback?.method || 'DirectPlay';
        const reporter = new PlaybackReporter(() => {
            if (owner.isCurrent(session) && mediaRef.current === media) {
                reportAudio = audioIndexRef.current;
                reportSubtitle = subtitleIndexRef.current;
                reportMethod = methodRef.current;
            }
            return {
            itemId,
            mediaSourceId: session.mediaSourceId,
            playSessionId: session.playSessionId,
            liveStreamId,
            positionSeconds: media.position,
            durationSeconds: media.duration,
            canSeek: media.frozen ? undefined : seekBounds(video.duration, rangesOf(video.seekable)).seekable,
            paused: video.paused,
            muted: video.muted,
            volume: video.volume,
            audioStreamIndex: reportAudio,
            subtitleStreamIndex: reportSubtitle,
            playMethod: reportMethod,
            aspectRatio,
            startedAtMs
        }; }, {
            start: report => owner.isCurrent(session) ? client.reportPlaybackStart(report) : false,
            progress: report => owner.isCurrent(session) ? client.reportPlaybackProgress(report) : false,
            stop: (report, keepalive) => {
                const retained = owner.retainsLiveStream(session);
                if (retained) {
                    if (session.playSessionId) {
                        void client.releasePlayback({ playSessionId: session.playSessionId }, liveStreamId);
                    }
                    return Promise.resolve(true);
                }
                return client.reportPlaybackStopped(report, keepalive).then(async saved => {
                    if (saved && !keepalive && owner.canRefresh(session)) onReported?.(itemId);
                    if (saved && liveStreamId) owner.markLiveReleased(session);
                    if (!saved && liveStreamId && owner.claimLiveCleanup(session)) {
                        if (await client.closeLiveStream(liveStreamId)) owner.markLiveReleased(session);
                    }
                    return saved;
                });
            }
        });
        reporterRef.current = reporter;
        const onPlay = () => {
            if (!owner.isCurrent(session)) return;
            if (liveStreamId && !owner.liveStreamFor(session)) return;
            if (!applyStartPosition(video)) return;
            rememberPosition(video);
            if (!reporter.isStarted) reporter.restart();
            else reporter.pulse();
        };
        const onPulse = () => { if (owner.isCurrent(session)) reporter.pulse(); };
        const onEnded = () => {
            const action = playbackEndedAction(isLivePlayback, progressWatchRef.current.liveReopenAttempted);
            if (action === 'stop') {
                reporter.stop(false);
                return;
            }
            if (action === 'fail') {
                setPlaybackError(t('Live TV stopped advancing after reconnecting.'));
                reporter.stop(true);
                return;
            }
            if (reopenInFlightRef.current) return;
            void reopenLiveStreamRef.current();
        };
        const onMediaError = () => {
            if (engineRef.current !== 'native') return;
            if (playback?.isLive && (!progressWatchRef.current.liveReopenAttempted || reopenInFlightRef.current)) return;
            reporter.stop(true);
        };
        let pageHidden = false;
        let liveRetainedOnHide = false;
        const onHide = (event: PageTransitionEvent) => {
            pageHidden = true;
            liveRetainedOnHide = pageHideStopDecision(isLivePlayback, event.persisted) === 'retain';
            if (liveRetainedOnHide) {
                reporter.pulse();
                return;
            }
            reporter.stop(false, true);
        };
        const onShow = () => {
            if (!pageHidden || video.ended || !owner.isCurrent(session)) return;
            pageHidden = false;
            if (liveRetainedOnHide) {
                liveRetainedOnHide = false;
                reporter.pulse();
                return;
            }
            void reporter.stopAsync(false, true).then(() => {
                if (!owner.isCurrent(session)) return;
                if (liveStreamId) void renegotiate({}, message => setPlaybackError(message));
                else reporter.resumeAfterHide();
            });
        };
        video.addEventListener('play', onPlay);
        const onReady = () => { if (!video.paused) onPlay(); };
        video.addEventListener('canplay', onReady);
        video.addEventListener('pause', onPulse);
        video.addEventListener('seeked', onPulse);
        video.addEventListener('volumechange', onPulse);
        video.addEventListener('ended', onEnded);
        video.addEventListener('error', onMediaError);
        window.addEventListener('pagehide', onHide);
        window.addEventListener('pageshow', onShow);
        if (!video.paused && video.readyState >= 1) onPlay();
        return () => {
            window.removeEventListener('pagehide', onHide);
            window.removeEventListener('pageshow', onShow);
            video.removeEventListener('play', onPlay);
            video.removeEventListener('canplay', onReady);
            video.removeEventListener('pause', onPulse);
            video.removeEventListener('seeked', onPulse);
            video.removeEventListener('volumechange', onPulse);
            video.removeEventListener('ended', onEnded);
            video.removeEventListener('error', onMediaError);
            if (mediaRef.current === media) rememberPosition(video);
            // The stop report already carries LiveStreamId and lets the server
            // close the tuner. Close explicitly only when stop delivery fails.
            media.frozen = true;
            void reporter.stopAsync(false).then(async saved => {
                if (saved || !liveStreamId) return;
                if (!owner.claimLiveCleanup(session)) return;
                if (await client.closeLiveStream(liveStreamId)) owner.markLiveReleased(session);
            });
            if (reporterRef.current === reporter) reporterRef.current = null;
        };
    }, [ api, item?.Id, url, playback?.direct, playback?.isLive, playback?.streams, playbackSession?.key, playbackSession?.mediaSourceId, playbackSession?.playSessionId, playbackSession?.liveStreamId ]);

    useEffect(() => { reporterRef.current?.pulse(); }, [ audioIndex, subtitleIndex ]);

    useEffect(() => {
        if (playbackError) rootRef.current?.querySelector<HTMLElement>('.player-error button')?.focus();
    }, [ playbackError ]);

    useEffect(() => {
        const video = videoRef.current;
        if (video) video.playbackRate = speed;
    }, [ speed, url ]);

    useLayoutEffect(() => {
        subtitleIndexRef.current = playback ? initialSubtitleIndex(playback) : null;
        audioIndexRef.current = playback ? initialAudioIndex(playback) : null;
        setSubtitleIndex(subtitleIndexRef.current);
        setAudioIndex(audioIndexRef.current);
    }, [ playback?.mediaSourceId, url, playbackSession?.key ]);

    useEffect(() => {
        setSubtitleOffset(0);
        offsetRef.current = 0;
        setSubtitleNote('');
        setAudioNote('');
    }, [ item?.Id ]);

    useEffect(() => {
        if (!api || !playback || playback.method === 'DirectPlay') return;
        let active = true;
        const timer = window.setTimeout(() => {
            void api.getPlaybackDiagnostics().then(info => { if (active) setDiagnostics(info); }).catch(() => undefined);
        }, 3000);
        return () => { active = false; window.clearTimeout(timer); };
    }, [ api, url, playback?.method ]);

    useEffect(() => {
        if (menu !== 'settings' || !api || !playback || playback.method === 'DirectPlay') return;
        let active = true;
        void api.getPlaybackDiagnostics().then(info => { if (active) setDiagnostics(info); }).catch(() => undefined);
        return () => { active = false; };
    }, [ menu, api, url ]);

    useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        const onEnter = () => setPip(true);
        const onLeave = () => setPip(false);
        video.addEventListener('enterpictureinpicture', onEnter);
        video.addEventListener('leavepictureinpicture', onLeave);
        return () => {
            video.removeEventListener('enterpictureinpicture', onEnter);
            video.removeEventListener('leavepictureinpicture', onLeave);
        };
    }, []);

    useEffect(() => {
        if (!subtitleUrl) return;
        const video = videoRef.current;
        if (!video) return;
        const apply = () => applySubtitleOffset(video, offsetRef.current - mediaRef.current.offset, cueLine);
        video.textTracks.addEventListener('addtrack', apply);
        const timer = window.setTimeout(apply, 400);
        return () => {
            video.textTracks.removeEventListener('addtrack', apply);
            window.clearTimeout(timer);
        };
    }, [ subtitleUrl, secondaryUrl, subtitleOffset ]);

    useEffect(() => {
        const video = videoRef.current;
        if (!video || !playback || subtitleIndex === null || selectedSubtitle?.DeliveryMethod !== 'Embed') return;
        let requested = false;
        const apply = () => {
            if (applyEmbeddedSubtitle(video, playback.streams, subtitleIndex)) return;
            if (video.readyState < 3 || requested) return;
            requested = true;
            void renegotiate({ subtitleStreamIndex: subtitleIndex, forceTranscode: true }, message => setSubtitleNote(message));
        };
        video.addEventListener('canplay', apply);
        video.textTracks.addEventListener('addtrack', apply);
        apply();
        return () => { video.removeEventListener('canplay', apply); video.textTracks.removeEventListener('addtrack', apply); };
    }, [ url, subtitleIndex, playbackSession?.key ]);

    useEffect(() => {
        if (!activeSegment) return;
        if (segmentChoice === 'skip') {
            skippedSegments.current.add(activeSegmentKey);
            withVideo(video => {
                video.currentTime = clampSeek(mediaPosition(activeSegment.end, mediaRef.current.offset), seekBounds(video.duration, rangesOf(video.seekable)));
                rememberPosition(video);
                setCurrentTime(itemPosition(video.currentTime, mediaRef.current.offset));
            });
            setSkipNote(t('Skipped {0}', SEGMENT_LABELS[activeSegment.kind].toLowerCase()));
            const timer = window.setTimeout(() => setSkipNote(''), 3000);
            return () => window.clearTimeout(timer);
        }
        if (segmentChoice === 'prompt') setPromptEntry({ key: activeSegmentKey, at: currentTime });
    }, [ activeSegmentKey ]);

    useEffect(() => playQueue.subscribe(setQueue), []);
    useEffect(() => {
        setUpNextCard(null);
        setMovieEndScreenItemId(null);
        setMovieEndRecommendations([]);
        setMovieEndRecommendationState('idle');
        if (!remoteTrailer) playQueue.set(syncQueue(playQueue.get(), item));
    }, [ item?.Id ]);
    useEffect(() => {
        if (endScreenSessionRef.current === playbackSession?.key) return;
        endScreenSessionRef.current = playbackSession?.key;
        setMovieEndScreenItemId(null);
        setMovieEndRecommendations([]);
        setMovieEndRecommendationState('idle');
    }, [ playbackSession?.key ]);
    const upNextOpen = Boolean(upNextCard);
    useEffect(() => {
        if (!upNextOpen) return;
        rootRef.current?.querySelector<HTMLElement>('.player-up-next .button.primary')?.focus();
        const timer = window.setInterval(() => setUpNextCard(card => card && { ...card, remaining: card.remaining - 1 }), 1000);
        return () => window.clearInterval(timer);
    }, [ upNextOpen ]);
    useEffect(() => {
        if (!upNextCard || upNextCard.remaining > 0) return;
        // The queue may have changed while the countdown ran (shuffle/repeat toggles), so
        // what plays next comes from the live store, not the ended-time snapshot.
        const next = upNext(playQueue.get(), { autoplay: api?.session.user.Configuration?.EnableNextEpisodeAutoPlay, nextEpisode: neighbours.next, current: item });
        if (next) playQueued({ queue: next.queue, item: next.item });
        else setUpNextCard(null);
    }, [ upNextCard?.remaining ]);
    useEffect(() => {
        if (!movieEndScreenOpen || !item) return;
        let active = true;
        const apply = (items: MediaItem[]) => {
            if (!active) return;
            const seen = new Set([ item.Id ]);
            const suggestions = items.filter(candidate => {
                if (!candidate.Id || seen.has(candidate.Id) || !queueable(candidate)) return false;
                seen.add(candidate.Id);
                return true;
            }).slice(0, MOVIE_END_RECOMMENDATION_LIMIT);
            setMovieEndRecommendations(suggestions);
            setMovieEndRecommendationState('ready');
        };
        if (!api) {
            setMovieEndRecommendationState('error');
        } else {
            void api.getSimilarItems(item.Id, 12).then(apply).catch(() => {
                if (active) setMovieEndRecommendationState('error');
            });
        }
        return () => { active = false; };
    }, [ api, item?.Id, movieEndScreenOpen ]);
    useEffect(() => {
        if (!movieEndScreenOpen) return;
        const frame = window.requestAnimationFrame(() => {
            rootRef.current?.querySelector<HTMLElement>('.player-end-screen .player-end-card, .player-end-screen .player-end-replay')?.focus();
        });
        return () => window.cancelAnimationFrame(frame);
    }, [ movieEndScreenOpen, movieEndRecommendationState ]);

    const promptOutsideOsd = skipPromptShown && !osdOpen;
    useEffect(() => {
        if (promptOutsideOsd && tvRef.current) {
            rootRef.current?.querySelector<HTMLElement>('.player-skip-prompt button')?.focus();
            return;
        }
        const active = document.activeElement;
        if (!promptOutsideOsd && active instanceof Element && active.closest('.player-skip-prompt')) rootRef.current?.focus();
    }, [ promptOutsideOsd ]);

    useEffect(() => {
        skippedSegments.current = new Set();
        setPromptEntry(null);
        setSecondaryIndex(null);
    }, [ item?.Id ]);

    // Seasons and one season's episodes at a time keep long-running series reachable without loading every episode.
    useEffect(() => {
        setSeasonList([]);
        setEpisodesBySeason({});
        if (!api || !item?.SeriesId) return;
        let active = true;
        void api.getSeasons(item.SeriesId).then(response => {
            if (!active) return;
            const list = (response.Items || []).slice().sort((left, right) => (left.IndexNumber ?? 999) - (right.IndexNumber ?? 999));
            setSeasonList(list);
            setSeasonId(current => current || item.SeasonId || list.find(entry => entry.IndexNumber === item.ParentIndexNumber)?.Id || list[0]?.Id);
        }).catch(() => {
            if (active) setEpisodeState('error');
        });
        return () => { active = false; };
    }, [ api, item?.SeriesId ]);

    useEffect(() => { if (item?.SeasonId) setSeasonId(item.SeasonId); }, [ item?.Id, item?.SeasonId ]);

    useEffect(() => {
        if (!api || !item?.SeriesId || !seasonId) {
            setEpisodeState('idle');
            return;
        }
        if (episodesBySeason[seasonId]) {
            setEpisodeState('ready');
            return;
        }
        let active = true;
        setEpisodeState('loading');
        void api.getAllSeasonEpisodes(item.SeriesId, seasonId).then(list => {
            if (!active) return;
            setEpisodesBySeason(current => ({ ...current, [seasonId]: list }));
            setEpisodeState('ready');
        }).catch(() => {
            if (active) setEpisodeState('error');
        });
        return () => { active = false; };
    }, [ api, item?.SeriesId, seasonId, episodesBySeason ]);

    useEffect(() => {
        setNeighbours({ previous: null, next: null });
        if (!api || !item?.SeriesId || !item.Id) return;
        let active = true;
        void api.getAdjacentEpisodes(item.SeriesId, item.Id).then(list => {
            if (active) setNeighbours(adjacentEpisodes(list, item.Id));
        }).catch(() => undefined);
        return () => { active = false; };
    }, [ api, item?.SeriesId, item?.Id ]);

    useEffect(() => {
        if (!api || !item?.Id) {
            setCues([]);
            setChapters([]);
            setTrickplay(null);
            return;
        }
        let active = true;
        void api.getMediaSegments(item.Id).then(segments => {
            if (active) setCues(timelineCues(segments));
        }).catch(() => { if (active) setCues([]); });
        void api.getChapters(item.Id).then(raw => {
            if (active) setChapters(chapterList(raw, (item.RunTimeTicks || 0) / 10_000_000));
        }).catch(() => { if (active) setChapters([]); });
        void api.getTrickplay(item.Id).then(manifest => {
            if (active) setTrickplay(pickTrickplay(manifest, playback?.mediaSourceId));
        }).catch(() => { if (active) setTrickplay(null); });
        return () => { active = false; };
    }, [ api, item?.Id, playback?.mediaSourceId ]);

    useEffect(() => {
        if (menu !== 'episodes') return;
        document.querySelector('.player-episode.current')?.scrollIntoView({ block: 'nearest' });
    }, [ menu, item?.Id, seasonId, visibleEpisodes.length ]);

    useEffect(() => {
        enableHostFullscreen();
        return () => disableHostFullscreen();
    }, []);

    useEffect(() => {
        const video = videoRef.current;
        const session = typeof navigator !== 'undefined'
            ? (navigator as unknown as { mediaSession?: VideoMediaSession }).mediaSession
            : undefined;
        if (!video || !item || !session) return;
        const Metadata = (globalThis as unknown as { MediaMetadata?: new (value: unknown) => unknown }).MediaMetadata;
        const imageUrl = api?.imageUrl(item, 'Primary', 512) || '';
        if (Metadata) {
            try {
                session.metadata = new Metadata({
                    title: playbackTitle(item),
                    artist: item.SeriesName || '',
                    album: item.ParentIndexNumber === undefined ? '' : seasonLabel(item.ParentIndexNumber),
                    artwork: imageUrl ? [ { src: imageUrl, sizes: '512x512' } ] : []
                });
            } catch (_error) { /* Metadata is cosmetic. */ }
        }
        const setHandler = (action: string, handler: VideoMediaSessionHandler | null) => {
            try { session.setActionHandler(action, handler); } catch (_error) { /* Unsupported action. */ }
        };
        const updatePosition = () => {
            if (playback?.isLive || !session.setPositionState) return;
            rememberPosition(video);
            const duration = mediaRef.current.duration;
            if (!Number.isFinite(duration) || duration <= 0) return;
            const position = Math.min(duration, Math.max(0, mediaRef.current.position));
            try { session.setPositionState({ duration, position, playbackRate: video.playbackRate || 1 }); } catch (_error) { /* Invalid states are dropped. */ }
        };
        const updatePlaybackState = () => {
            try { session.playbackState = video.paused ? 'paused' : 'playing'; } catch (_error) { /* Cosmetic. */ }
        };
        const actions: Array<[string, VideoMediaSessionHandler | null]> = [
            [ 'play', () => { userPausedRef.current = false; void video.play(); } ],
            [ 'pause', () => { userPausedRef.current = true; setBufferState('ready'); video.pause(); } ],
            [ 'stop', () => { rememberPosition(video); onBackRef.current(); } ],
            [ 'seekto', details => { if (typeof details.seekTime === 'number') mediaSeekToRef.current(details.seekTime); } ],
            [ 'seekbackward', details => mediaSeekByRef.current(-(details.seekOffset || 10)) ],
            [ 'seekforward', details => mediaSeekByRef.current(details.seekOffset || 10) ],
            [ 'previoustrack', mediaPreviousRef.current ? () => mediaPreviousRef.current?.() : null ],
            [ 'nexttrack', mediaNextRef.current ? () => mediaNextRef.current?.() : null ]
        ];
        actions.forEach(([ action, handler ]) => setHandler(action, handler));
        video.addEventListener('timeupdate', updatePosition);
        video.addEventListener('durationchange', updatePosition);
        video.addEventListener('ratechange', updatePosition);
        video.addEventListener('playing', updatePlaybackState);
        video.addEventListener('pause', updatePlaybackState);
        updatePosition();
        updatePlaybackState();
        return () => {
            video.removeEventListener('timeupdate', updatePosition);
            video.removeEventListener('durationchange', updatePosition);
            video.removeEventListener('ratechange', updatePosition);
            video.removeEventListener('playing', updatePlaybackState);
            video.removeEventListener('pause', updatePlaybackState);
            actions.forEach(([ action ]) => setHandler(action, null));
            try { session.metadata = null; session.playbackState = 'none'; } catch (_error) { /* Cosmetic. */ }
        };
    }, [ api, item?.Id, playback?.isLive, Boolean(mediaPreviousRef.current), Boolean(mediaNextRef.current) ]);

    useEffect(() => {
        const video = videoRef.current;
        if (!video || !item || !hasNativeShell()) return;
        const imageUrl = api?.imageUrl(item, 'Primary', 600) || undefined;
        let lastUpdate = 0;
        const update = (action: string) => {
            lastUpdate = Date.now();
            updateHostMediaSession(hostMediaSessionInfo(item, {
                action,
                positionSeconds: mediaRef.current.position || video.currentTime + mediaRef.current.offset,
                durationSeconds: mediaRef.current.duration || video.duration,
                paused: video.paused,
                imageUrl,
            }));
        };
        const onPlaying = () => update('playing');
        const onPause = () => update('pause');
        const onTime = () => { if (Date.now() - lastUpdate >= 5000) update('timeupdate'); };
        const onVolume = () => updateHostVolume(video.muted ? 0 : video.volume);
        video.addEventListener('playing', onPlaying);
        video.addEventListener('pause', onPause);
        video.addEventListener('timeupdate', onTime);
        video.addEventListener('volumechange', onVolume);
        return () => {
            video.removeEventListener('playing', onPlaying);
            video.removeEventListener('pause', onPause);
            video.removeEventListener('timeupdate', onTime);
            video.removeEventListener('volumechange', onVolume);
            hideHostMediaSession();
        };
    }, [ item?.Id ]);

    useEffect(() => {
        const onFullscreenChange = () => setFullscreen(currentFullscreenElement() === rootRef.current);
        document.addEventListener('fullscreenchange', onFullscreenChange);
        document.addEventListener('webkitfullscreenchange', onFullscreenChange);
        document.addEventListener('mozfullscreenchange', onFullscreenChange);
        return () => {
            document.removeEventListener('fullscreenchange', onFullscreenChange);
            document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
            document.removeEventListener('mozfullscreenchange', onFullscreenChange);
        };
    }, []);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.key === 'Tab' && rootRef.current) {
                const endScreen = rootRef.current.querySelector<HTMLElement>('.player-end-screen');
                if (endScreen && !osdRef.current) {
                    const controls = Array.from(endScreen.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')).filter(el => el.getClientRects().length);
                    if (controls.length) {
                        const index = controls.indexOf(document.activeElement as HTMLElement);
                        if (index < 0) { event.preventDefault(); controls[0].focus(); return; }
                        if (event.shiftKey && index === 0) { event.preventDefault(); controls[controls.length - 1].focus(); return; }
                        if (!event.shiftKey && index === controls.length - 1) { event.preventDefault(); controls[0].focus(); return; }
                        return;
                    }
                }
                // Keyboard focus must never land on controls the user cannot see.
                if (!osdRef.current) {
                    event.preventDefault();
                    reveal();
                    window.requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>('.player-play, .player-control')?.focus());
                    return;
                }
                reveal();
                const controls = Array.from(rootRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])')).filter(el => el.getClientRects().length);
                if (controls.length) {
                    const first = controls[0], last = controls[controls.length - 1];
                    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); return; }
                    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); return; }
                }
            }
            const key = event.key;
            const back = key === 'Escape' || key === 'Backspace' || key === 'Back' || key === 'BrowserBack' || key === 'GoBack' || event.keyCode === 461 || event.keyCode === 10009;
            if (back) {
                event.preventDefault();
                event.stopPropagation();
                if (menuRef.current) {
                    menuRef.current = null;
                    setMenu(null);
                    reveal();
                    return;
                }
                if (upNextRef.current) {
                    setUpNextCard(null);
                    reveal();
                    return;
                }
                if (osdRef.current) hideOsd();
                else onBackRef.current();
                return;
            }
            const action = classifyPlayerKey(key, event.keyCode);
            const onSkipPrompt = event.target instanceof Element && Boolean(event.target.closest('.player-skip-prompt, .player-up-next'));
            const inEndScreen = event.target instanceof Element && Boolean(event.target.closest('.player-end-screen'));
            if (inEndScreen && (action === 'select' || key === ' ' || key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown')) return;
            if (action === 'select' && !osdRef.current && !onSkipPrompt) {
                event.preventDefault();
                reveal();
                return;
            }
            if (action === 'toggle' || action === 'play' || action === 'pause' || action === 'stop' || action === 'rewind' || action === 'fast-forward') {
                event.preventDefault();
                if (action === 'stop') {
                    withVideo(rememberPosition);
                    onBackRef.current();
                    return;
                }
                if (action === 'rewind' || action === 'fast-forward') {
                    seekBy(action === 'rewind' ? -10 : 10);
                    reveal();
                    return;
                }
                withVideo(video => {
                    if (action === 'play') { userPausedRef.current = false; void video.play(); }
                    else if (action === 'pause') { userPausedRef.current = true; setBufferState('ready'); video.pause(); }
                    else if (video.paused) { userPausedRef.current = false; void video.play(); }
                    else { userPausedRef.current = true; setBufferState('ready'); video.pause(); }
                });
                reveal();
                return;
            }
            const inOverlay = event.target instanceof Element && Boolean(event.target.closest('.player-drawer, .player-menu'));
            if (inOverlay) {
                reveal();
                return;
            }
            const arrow = key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown';
            if (tvRef.current && osdRef.current && arrow) return;
            // TV pattern: with the bar hidden, the first arrow press only summons it.
            // Left/Right would otherwise seek and Up/Down would change the volume as a
            // side effect of peeking — the Magic Remote pointer already reveals cleanly.
            if (tvRef.current && !osdRef.current && arrow) {
                event.preventDefault();
                reveal();
                return;
            }
            if (event.target instanceof HTMLInputElement && (key === 'ArrowLeft' || key === 'ArrowRight')) {
                reveal();
                return;
            }
            if (key === ' ' || key === 'k' || key === 'K') {
                if (event.target instanceof HTMLButtonElement) {
                    reveal();
                    return;
                }
                event.preventDefault();
                togglePlay();
                return;
            }
            if (key === 'ArrowLeft' || key === 'j' || key === 'J') {
                event.preventDefault();
                seekBy(-10);
                return;
            }
            if (key === 'ArrowRight' || key === 'l' || key === 'L') {
                event.preventDefault();
                seekBy(10);
                return;
            }
            if (key === 'ArrowUp') {
                event.preventDefault();
                withVideo(video => setPlayerVolume((video.muted ? 0 : video.volume) + 0.05, false));
                return;
            }
            if (key === 'ArrowDown') {
                event.preventDefault();
                withVideo(video => setPlayerVolume((video.muted ? 0 : video.volume) - 0.05, false));
                return;
            }
            if (key === 'm' || key === 'M') {
                event.preventDefault();
                toggleMute();
                return;
            }
            if (key === 'f' || key === 'F') {
                event.preventDefault();
                toggleFullscreen();
                return;
            }
            if (/^[0-9]$/.test(key)) {
                event.preventDefault();
                withVideo(video => {
                    const range = seekBounds(video.duration, rangesOf(video.seekable));
                    if (!range.seekable) return;
                    seekTo(range.start + (range.end - range.start) * (Number(key) / 10));
                });
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    const onPointerMove = (event: PointerEvent) => {
        if (event.pointerType === 'touch') return;
        const previous = lastPointer.current;
        const point = { x: event.clientX, y: event.clientY };
        lastPointer.current = point;
        if (!osdRef.current && previous && Math.hypot(point.x - previous.x, point.y - previous.y) < 8) return;
        reveal();
    };

    /**
     * webOS TV 4 runs Chromium 53, which predates PointerEvent (Chrome 55): the stage's
     * pointer handlers never fire there, and the Magic Remote only produces legacy mouse
     * events. The mouse fallbacks below run only where PointerEvent is missing, so modern
     * browsers never see a doubled event.
     */
    const pointerEventsSupported = typeof window !== 'undefined' && typeof (window as Window & { PointerEvent?: unknown }).PointerEvent !== 'undefined';
    const onMouseMove = (event: MouseEvent) => {
        if (pointerEventsSupported) return;
        onPointerMove(event as unknown as PointerEvent);
    };

    const onPointerDown = (event: PointerEvent) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('.player-osd, .player-drawer, .player-menu-scrim, .player-error, .player-end-screen')) {
            reveal();
            return;
        }
        if (menuRef.current) {
            closeMenu();
            reveal();
            return;
        }
        if (event.pointerType === 'touch') {
            if (osdRef.current) hideOsd();
            else reveal();
            return;
        }
        if (event.button !== 0) return;
        if (clickTimer.current) {
            window.clearTimeout(clickTimer.current);
            clickTimer.current = undefined;
            return;
        }
        clickTimer.current = window.setTimeout(() => {
            clickTimer.current = undefined;
            togglePlay();
        }, 250);
    };

    const onMouseDown = (event: MouseEvent) => {
        if (pointerEventsSupported) return;
        if (event.button !== 0) return;
        onPointerDown(event as unknown as PointerEvent);
    };

    /** Magic Remote scroll wheel: volume without opening a menu, TV clients only. Desktop keeps wheel untouched. */
    const onStageWheel = (event: WheelEvent) => {
        if (!tvRef.current) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('.player-menu, .player-drawer, .player-error, .player-end-screen')) return;
        const delta = event.deltaY || event.deltaX;
        if (!Number.isFinite(delta) || delta === 0) return;
        withVideo(video => setPlayerVolume(video.volume + (delta < 0 ? 0.05 : -0.05), false));
    };

    const onDoubleClick = (event: MouseEvent) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('.player-osd, .player-drawer, .player-error, .player-end-screen')) return;
        if (clickTimer.current) {
            window.clearTimeout(clickTimer.current);
            clickTimer.current = undefined;
        }
        toggleFullscreen();
    };

    const holdUntilRelease = (alsoDragging: boolean) => {
        if (alsoDragging) draggingRef.current = true;
        holdingRef.current = true;
        clearHideTimer();
        if (releaseRef.current) return;
        const release = () => {
            // The mouse fallback below can reach an already-run release (pointerup then
            // compat mouseup); only the registered release may run.
            if (releaseRef.current !== release) return;
            draggingRef.current = false;
            holdingRef.current = false;
            window.removeEventListener('pointerup', release);
            window.removeEventListener('pointercancel', release);
            window.removeEventListener('mouseup', release);
            releaseRef.current = null;
            if (!draggingRef.current) setSeekHover(null);
            if (aliveRef.current) reveal();
        };
        releaseRef.current = release;
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', release);
        // Legacy mouse fallback for engines without PointerEvent (webOS TV 4); harmless
        // elsewhere because the guard above makes the second invocation a no-op.
        window.addEventListener('mouseup', release);
    };

    const hoverStyle = seekHover ? { left: `${Math.min(Math.max(seekHover.x, 90), Math.max(90, seekHover.width - 90))}px` } : undefined;
    const frameScale = hoverFrame ? 176 / hoverFrame.width : 1;

    return <div
        ref={rootRef}
        class="player-stage"
        tabIndex={-1}
        data-osd-open={osdOpen ? 'true' : 'false'}
        data-end-screen-open={movieEndScreenOpen ? 'true' : 'false'}
        data-menu-open={menu ? 'true' : 'false'}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onWheel={onStageWheel}
        onDblClick={onDoubleClick}
    >
        <video
            ref={videoRef}
            class="player-video"
            data-fit={fit}
            crossOrigin={crossOrigin}
            src={hlsPlayback ? undefined : url}
            autoPlay
            playsInline
            onEmptied={() => { if (mediaRef.current.loaded) mediaRef.current.frozen = true; }}
            onProgress={event => refreshBufferedRanges(event.currentTarget as HTMLVideoElement)}
            onTimeUpdate={event => {
                const video = event.target as HTMLVideoElement;
                refreshBufferedRanges(video);
                observeProgressRef.current(video);
                rememberPosition(video);
                if (!Number.isFinite(video.duration)) setLiveRanges(rangesOf(video.seekable));
                if (draggingRef.current || mediaRef.current.pendingStart > 0) return;
                setCurrentTime(itemPosition(video.currentTime || 0, mediaRef.current.offset));
            }}
            onLoadedMetadata={event => {
                const video = event.target as HTMLVideoElement;
                const media = mediaRef.current;
                media.loaded = true;
                refreshBufferedRanges(video);
                applyStartPosition(video);
                rememberPosition(video);
                setDuration(itemPosition(video.duration || 0, media.offset));
                setLiveRanges(rangesOf(video.seekable));
                video.playbackRate = speed;
                video.volume = volume;
                const tracks = browserAudioTracks(video);
                const selected = audioStreams.findIndex(stream => stream.Index === audioIndexRef.current);
                if (playback?.method === 'DirectPlay' && tracks?.length === audioStreams.length && selected >= 0) {
                    for (let index = 0; index < tracks.length; index++) tracks[index].enabled = index === selected;
                }
            }}
            onCanPlay={event => {
                const video = event.currentTarget as HTMLVideoElement;
                refreshBufferedRanges(video);
                if (video.paused && bufferStateRef.current !== 'reconnecting') {
                    clearBufferingTimer();
                    setBufferState('ready');
                }
            }}
            onDurationChange={event => {
                const video = event.target as HTMLVideoElement;
                refreshBufferedRanges(video);
                setDuration(itemPosition(video.duration || 0, mediaRef.current.offset));
            }}
            onPlay={() => { setPaused(false); pausedRef.current = false; reveal(); }}
            onEnded={() => { if (remoteTrailer || sessionOwner.isCurrent(playbackSession)) endedRef.current(); }}
            onPlaying={() => {
                userPausedRef.current = false;
                const ready = !expectsVideoFrames || firstVideoFrameRef.current;
                if (ready) clearBufferingTimer();
                setPaused(false);
                pausedRef.current = false;
                setBufferState(ready ? 'ready' : 'buffering');
                setPlaybackError('');
                reveal();
            }}
            onWaiting={event => { if (!(event.currentTarget as HTMLVideoElement).paused && !playbackError) scheduleBufferingIndicator(); }}
            onStalled={event => { if (!(event.currentTarget as HTMLVideoElement).paused && !playbackError) scheduleBufferingIndicator(); }}
            onPause={() => {
                setPaused(true);
                pausedRef.current = true;
                clearBufferingTimer();
                if (bufferStateRef.current !== 'reconnecting') setBufferState('ready');
                reveal();
            }}
            onVolumeChange={event => {
                const video = event.target as HTMLVideoElement;
                setVolume(video.volume);
                setMuted(video.muted);
                choosePreference({ volume: video.volume });
            }}
            onError={() => {
                if (!aliveRef.current || reopenInFlightRef.current) return;
                if (fallbackNativeHls()) return;
                if (engineRef.current !== 'native') return;
                clearBufferingTimer();
                setPaused(true);
                pausedRef.current = true;
                if (playback?.isLive && !progressWatchRef.current.liveReopenAttempted) {
                    progressWatchRef.current = { ...progressWatchRef.current, liveReopenAttempted: true };
                    void reopenLiveStreamRef.current();
                    return;
                }
                setBufferState('ready');
                setPlaybackError(remoteTrailer ? t('This trailer could not be played. Try again or choose another title.') : PLAYBACK_ERROR);
                reveal();
                onErrorRef.current();
            }}
        >
            {subtitleUrl && <track kind="subtitles" src={subtitleUrl} default label={t('Subtitles')} onError={() => setSubtitleNote(crossOrigin
                ? t('Subtitles could not be loaded. The server must allow this site in its CORS hosts setting.')
                : t('Subtitles could not be loaded from the server.'))} onLoad={() => withVideo(video => applySubtitleOffset(video, offsetRef.current - mediaRef.current.offset, cueLine))} />}
            {secondaryUrl && <track kind="subtitles" src={secondaryUrl} label={SECONDARY_TRACK_LABEL} onLoad={event => {
                (event.currentTarget as HTMLTrackElement).track.mode = 'showing';
                withVideo(video => applySubtitleOffset(video, offsetRef.current - mediaRef.current.offset, cueLine));
            }} onError={() => setSubtitleNote(t('Secondary subtitles could not be loaded from the server.'))} />}
        </video>
        {bufferState !== 'ready' && !playbackError && <div class="player-buffering" role="status" aria-live="polite" aria-atomic="true">
            <span class="mini-spinner player-buffering-spinner" aria-hidden="true" />
            <span>{bufferState === 'reconnecting' && playback?.isLive ? t('Reconnecting to Live TV…') : t('Buffering…')}</span>
        </div>}
        <style>{captionCss(captionStyle)}</style>
        {!osdOpen && skipPromptShown && skip && <div class="player-skip-prompt"><button data-focusable="true" class="player-skip" type="button" onClick={() => seekTo(skip.end)}>{t(skip.label)}</button></div>}
        {skipNote && <p class="player-skip-note" role="status">{skipNote}</p>}
        {movieEndScreenOpen && item && <div class="player-end-screen" role="dialog" aria-modal="true" aria-label={t('Your next watch')} data-focusable="scope">
            <div class="player-end-content">
                <div class="player-end-heading">
                    <div>
                        <p class="player-end-eyebrow">{t('Your next watch')}</p>
                        <h2>{playbackTitle(item)}</h2>
                    </div>
                    <p class="player-end-section-title">{t('More like this')}</p>
                </div>
                {movieEndRecommendationState === 'loading' && <p class="player-end-status" role="status" aria-live="polite">{t('Loading recommendations from your library…')}</p>}
                {movieEndRecommendationState === 'error' && <p class="player-end-status" role="status">{t('Recommendations could not load.')}</p>}
                {movieEndRecommendationState === 'ready' && movieEndRecommendations.length === 0 && <p class="player-end-status">{t('No similar titles are available right now.')}</p>}
                {movieEndRecommendations.length > 0 && <div class="player-end-recommendations">
                    {api && movieEndRecommendations.map(recommendation => <PlayerEndRecommendationCard key={recommendation.Id} api={api} item={recommendation} onPlay={next => onPlayItemRef.current(next)} />)}
                </div>}
                <div class="player-end-actions">
                    <button data-focusable="true" class="button primary player-end-replay" type="button" onClick={restartMovie}>{t('Replay')}</button>
                    <button data-focusable="true" class="button secondary" type="button" onClick={() => onBackRef.current()}>{t('Back')}</button>
                </div>
            </div>
        </div>}
        {upNextCard && <div class="player-up-next" role="dialog" aria-label={t('Up next')} data-focusable="scope">
            {api && <img src={api.imageUrl(upNextCard.item, 'Primary', 320)} alt="" />}
            <div>
                <p class="player-up-next-label">{upNextCard.source === 'queue' ? t('Next in queue') : t('Next episode')}</p>
                <strong>{playbackTitle(upNextCard.item)}</strong>
                <p role="status" aria-live="polite">{t('Playing in {0}s', Math.max(0, upNextCard.remaining))}</p>
                <div class="player-up-next-actions">
                    <button data-focusable="true" class="button primary" type="button" onClick={() => playQueued(upNextCard)}>{t('Play now')}</button>
                    <button data-focusable="true" class="button secondary" type="button" onClick={() => setUpNextCard(null)}>{t('Cancel')}</button>
                </div>
            </div>
        </div>}
        {playbackError && <div class="player-error" role="alert">
            <p>{playbackError}</p>
            {remoteTrailer && <div class="player-error-actions">
                <button data-focusable="true" class="button secondary" type="button" onClick={() => {
                    setPlaybackError('');
                    setBufferState('buffering');
                    userPausedRef.current = false;
                    withVideo(video => {
                        video.load();
                        void video.play().catch(() => {
                            if (!aliveRef.current) return;
                            setBufferState('ready');
                            setPlaybackError(t('This trailer could not be played. Try again or choose another title.'));
                        });
                    });
                }}>{t('Retry')}</button>
                <button data-focusable="true" class="button secondary" type="button" onClick={() => onBackRef.current()}>{t('Back')}</button>
            </div>}
            {onRenegotiate && <div class="player-error-actions">
                <button data-focusable="true" class="button secondary" type="button" disabled={switching} onClick={() => {
                    setPlaybackError('');
                    userPausedRef.current = false;
                    if (playback?.isLive) void reopenLiveStreamRef.current();
                    else void renegotiate({}, message => setPlaybackError(message));
                }}>{t('Retry from {0}', formatTime(mediaRef.current.position))}</button>
                {playback?.method !== 'Transcode' || !diagnostics || diagnostics.IsVideoDirect ? <button data-focusable="true" class="button secondary" type="button" disabled={switching} onClick={() => { setPlaybackError(''); userPausedRef.current = false; void renegotiate({ forceTranscode: true }, message => setPlaybackError(message)); }}>{t('Convert the stream')}</button> : null}
                <button data-focusable="true" class="button secondary" type="button" disabled={switching} onClick={() => { setPlaybackError(''); userPausedRef.current = false; void renegotiate({ forceTranscode: true, maxBitrate: 4_000_000 }, message => setPlaybackError(message)); }}>{t('Try lower quality')}</button>
            </div>}
        </div>}
        <header class="player-osd player-osd-top">
            <button data-focusable={focusable} class="player-back" type="button" onClick={() => onBackRef.current()}><span class="dir-arrow" aria-hidden="true"><PlayerIcon name="back" size={20} /></span> <span>{t('Back')}</span></button>
            <h1>{title}</h1>
            {chapters.length > 0 && <button data-focusable={focusable} class="player-control player-chapters" type="button" aria-label={t('Chapters')} aria-expanded={menu === 'chapters'} onClick={() => chooseMenu('chapters')}>
                <PlayerIcon name="chapters" />
            </button>}
            {isEpisode && <button data-focusable={focusable} class="player-control player-episodes" type="button" aria-label={t('Episodes')} aria-expanded={menu === 'episodes'} onClick={() => chooseMenu('episodes')}>
                <PlayerIcon name="episodes" />
            </button>}
        </header>
        {menu && <div class="player-menu-scrim" aria-hidden="true" onPointerDown={closeMenu} onMouseDown={closeMenu} />}
        <footer class="player-osd player-osd-bottom">
            {skip && <div class="player-skip-row"><button data-focusable={focusable} class="player-skip" type="button" onClick={() => seekTo(skip.end)}>{t(skip.label)}</button></div>}
            <div class="player-timeline">
                <span class="player-time">{bounds.live ? (bounds.seekable ? `−${formatTime(Math.max(0, bounds.end - currentTime))}` : 'LIVE') : formatTime(currentTime)}</span>
                <div
                    class="player-seek-wrap"
                    ref={seekWrapRef}
                    onPointerMove={event => {
                        if (event.pointerType === 'touch' && !draggingRef.current) return;
                        placeSeekHoverAt(event.clientX);
                    }}
                    onMouseMove={event => {
                        if (pointerEventsSupported) return;
                        placeSeekHoverAt(event.clientX);
                    }}
                    onPointerLeave={() => { if (!draggingRef.current) setSeekHover(null); }}
                >
                    <div class="player-seek-buffer" aria-hidden="true">
                        {seekProgress.buffered.map((range, index) => <span key={`buffered-${index}`} class="player-buffered-range" style={{ left: `${range.leftPercent}%`, width: `${range.widthPercent}%` }} />)}
                        <span class="player-played-progress" style={{ width: `${seekProgress.playedPercent}%` }} />
                    </div>
                    <div class="player-cues" aria-hidden="true">
                        {cues.map(cue => {
                            const box = bounds.live ? null : cueBox(cue, duration);
                            if (!box) return null;
                            return <span key={`${cue.kind}-${cue.start}`} class={`player-cue ${cue.kind}`} style={box} />;
                        })}
                        {!bounds.live && duration > 0 && chapters.slice(1).map(chapter => <span key={chapter.index} class="player-chapter-mark" style={{ left: `${Math.min(100, chapter.start / duration * 100)}%` }} />)}
                    </div>
                    {seekHover && <div class="player-trickplay" style={hoverStyle}>
                        {!hoverTile && hoverChapter?.imageTag && api && item && <img class="player-chapter-thumb" src={api.chapterImageUrl(item.Id, hoverChapter.index, hoverChapter.imageTag, 176)} alt="" />}
                        {hoverChapter && <strong class="player-chapter-name">{hoverChapter.name}</strong>}
                        {hoverFrame && hoverTile && <div class="player-trickplay-frame" style={{ width: '176px', height: `${hoverFrame.height * frameScale}px`, backgroundImage: `url("${hoverTile}")`, backgroundPosition: `-${hoverFrame.x * frameScale}px -${hoverFrame.y * frameScale}px`, backgroundSize: `${hoverFrame.sheetWidth * frameScale}px ${hoverFrame.sheetHeight * frameScale}px` }} />}
                        <span>{formatTime(seekHover.time)}</span>
                    </div>}
                    <input
                        data-focusable={focusable}
                        class="player-slider player-seek"
                        type="range"
                        min={bounds.start}
                        max={bounds.end}
                        step="0.1"
                        value={Math.min(Math.max(currentTime, bounds.start), bounds.end)}
                        aria-label={bounds.live ? t('Seek within the live buffer') : t('Seek')}
                        disabled={!bounds.seekable}
                        onPointerDown={() => holdUntilRelease(true)}
                        onMouseDown={() => { if (!pointerEventsSupported) holdUntilRelease(true); }}
                        onInput={event => {
                            const next = clampSeek(Number((event.target as HTMLInputElement).value), bounds);
                            setCurrentTime(next);
                            seekTo(next);
                            const rect = seekWrapRef.current?.getBoundingClientRect();
                            const span = bounds.end - bounds.start;
                            if (rect) setSeekHover({ time: next, x: span > 0 ? ((next - bounds.start) / span) * rect.width : 0, width: rect.width });
                        }}
                        onFocus={() => {
                            const rect = seekWrapRef.current?.getBoundingClientRect();
                            const span = bounds.end - bounds.start;
                            if (!rect || span <= 0) return;
                            setSeekHover({ time: currentTime, x: ((currentTime - bounds.start) / span) * rect.width, width: rect.width });
                        }}
                        onBlur={() => { if (!draggingRef.current) setSeekHover(null); }}
                    />
                </div>
                {bounds.live
                    ? <button data-focusable={focusable} class="player-time player-live-edge" type="button" disabled={!bounds.seekable || bounds.end - currentTime < 10} onClick={() => seekTo(bounds.end)}>{t('Go live')}</button>
                    : <span class="player-time">{formatTime(duration)}</span>}
            </div>
            <div class="player-transport">
                {queueCurrent
                    ? <button data-focusable={focusable} class="player-control" type="button" aria-label={t('Previous in queue')} disabled={!queuePrevious} onClick={() => playQueued(queuePrevious)}><PlayerIcon name="previous" /></button>
                    : isEpisode && <button data-focusable={focusable} class="player-control" type="button" aria-label={t('Previous episode')} disabled={!neighbours.previous} onClick={() => neighbours.previous && onPlayItemRef.current(neighbours.previous)}><PlayerIcon name="previous" /></button>}
                {chapters.length > 0 && <button data-focusable={focusable} class="player-control" type="button" aria-label={t('Previous chapter')} onClick={() => { const target = adjacentChapterStart(chapters, currentTime, -1); if (target !== null) seekTo(target); }}><PlayerIcon name="chapter-prev" /></button>}
                <button data-focusable={focusable} class="player-control" type="button" aria-label={t('Rewind 10 seconds')} onClick={() => seekBy(-10)}><PlayerIcon name="rewind-10" /></button>
                <button data-focusable={focusable} class="player-control player-play" type="button" aria-label={paused ? t('Play') : t('Pause')} onClick={togglePlay}><PlayerIcon name={paused ? 'play' : 'pause'} size={28} /></button>
                <button data-focusable={focusable} class="player-control" type="button" aria-label={t('Fast forward 10 seconds')} onClick={() => seekBy(10)}><PlayerIcon name="forward-10" /></button>
                {chapters.length > 0 && <button data-focusable={focusable} class="player-control" type="button" aria-label={t('Next chapter')} disabled={adjacentChapterStart(chapters, currentTime, 1) === null} onClick={() => { const target = adjacentChapterStart(chapters, currentTime, 1); if (target !== null) seekTo(target); }}><PlayerIcon name="chapter-next" /></button>}
                {queueCurrent
                    ? <button data-focusable={focusable} class="player-control" type="button" aria-label={queueNext ? t('Next in queue: {0}', playbackTitle(queueNext.item)) : t('Next in queue')} disabled={!queueNext} onClick={() => playQueued(queueNext)}><PlayerIcon name="next" /></button>
                    : isEpisode && <button data-focusable={focusable} class="player-control" type="button" aria-label={t('Next episode')} disabled={!neighbours.next} onClick={() => neighbours.next && onPlayItemRef.current(neighbours.next)}><PlayerIcon name="next" /></button>}
                {queueCurrent && queue.order.length > 1 && <button data-focusable={focusable} class={queue.shuffle ? 'player-control active' : 'player-control'} type="button" aria-label={t('Shuffle queue')} aria-pressed={queue.shuffle} onClick={() => playQueue.update(current => toggleShuffle(current))}><PlayerIcon name="shuffle" /></button>}
                {queueCurrent && <button data-focusable={focusable} class={queue.repeat !== 'off' ? 'player-control active' : 'player-control'} type="button" aria-label={REPEAT_LABELS[queue.repeat]} title={t('{0} more in queue', upcoming(queue).length)} onClick={() => playQueue.update(current => ({ ...current, repeat: cycleRepeat(current.repeat) }))}><PlayerIcon name={queue.repeat === 'one' ? 'repeat-one' : 'repeat'} /></button>}
                <div class="player-pop">
                    <button ref={captionsButtonRef} data-focusable={focusable} class={menu === 'captions' ? 'player-control active' : 'player-control'} type="button" aria-label={t('Audio and subtitles')} aria-expanded={menu === 'captions'} onClick={() => chooseMenu('captions')}><PlayerIcon name="captions" /></button>
                    {menu === 'captions' && <div class="player-menu" style={menuPosition ? { position: 'fixed', left: `${menuPosition.left}px`, right: 'auto', bottom: `${menuPosition.bottom}px`, width: `${menuPosition.width}px`, maxHeight: `${menuPosition.maxHeight}px` } : undefined} role="dialog" aria-label={t('Audio and subtitles')}>
                        <p class="player-menu-label">{t('Audio')}</p>
                        {audioStreams.length ? audioStreams.map(stream => <button data-focusable={focusable} key={stream.Index} class={audioIndex === stream.Index ? 'player-menu-item active' : 'player-menu-item'} aria-pressed={audioIndex === stream.Index} type="button" onClick={() => selectAudio(stream.Index)}>{streamLabel(stream)}</button>) : <p class="player-menu-note">{t('No alternate audio tracks were reported.')}</p>}
                        {audioNote && <p class="player-menu-note">{audioNote}</p>}
                        <p class="player-menu-label">{t('Subtitles')}</p>
                        <button data-focusable={focusable} class={subtitleIndex === null ? 'player-menu-item active' : 'player-menu-item'} aria-pressed={subtitleIndex === null} type="button" onClick={() => selectSubtitle(null)}>{t('Off')}</button>
                        {subtitleStreams.map(stream => <button data-focusable={focusable} key={stream.Index} class={subtitleIndex === stream.Index ? 'player-menu-item active' : 'player-menu-item'} aria-pressed={subtitleIndex === stream.Index} type="button" disabled={switching} onClick={() => selectSubtitle(stream.Index)}>{streamLabel(stream)}{stream.IsTextSubtitleStream ? '' : t(' · burned in')}</button>)}
                        {subtitleNote && <p class="player-menu-note">{subtitleNote}</p>}
                        {styledSubtitle && <p class="player-menu-note">{t('Styled ASS/SSA subtitles show as plain text here. To keep their styling, choose “Also burn in styled ASS/SSA subtitles” under Subtitle preferences.')}</p>}
                        {subtitleStreams.some(stream => stream.IsTextSubtitleStream && stream.Index !== subtitleIndex) && <>
                            <p class="player-menu-label">{t('Secondary subtitles')}</p>
                            <button data-focusable={focusable} class={secondaryIndex === null ? 'player-menu-item active' : 'player-menu-item'} aria-pressed={secondaryIndex === null} type="button" onClick={() => { setSecondaryIndex(null); reveal(); }}>{t('Off')}</button>
                            {subtitleStreams.filter(stream => stream.IsTextSubtitleStream && stream.Index !== subtitleIndex).map(stream => <button data-focusable={focusable} key={stream.Index} class={secondaryIndex === stream.Index ? 'player-menu-item active' : 'player-menu-item'} aria-pressed={secondaryIndex === stream.Index} type="button" onClick={() => { setSecondaryIndex(stream.Index); reveal(); }}>{streamLabel(stream)}</button>)}
                            <p class="player-menu-note">{t('Secondary subtitles appear at the top of the picture.')}</p>
                        </>}
                        <div class="player-offset">
                            <span>{t('Subtitle offset')}</span>
                            <button data-focusable={focusable} type="button" onClick={() => shiftSubtitles(-0.5)} aria-label={t('Shift subtitles earlier')}>−0.5s</button>
                            <strong>{subtitleOffset > 0 ? `+${subtitleOffset.toFixed(1)}s` : `${subtitleOffset.toFixed(1)}s`}</strong>
                            <button data-focusable={focusable} type="button" onClick={() => shiftSubtitles(0.5)} aria-label={t('Shift subtitles later')}>+0.5s</button>
                        </div>
                    </div>}
                </div>
                <div class="player-volume-pop">
                    <button data-focusable={focusable} class="player-control" type="button" aria-label={muted || volume === 0 ? t('Unmute') : t('Mute')} onClick={toggleMute}><PlayerIcon name={muted || volume === 0 ? 'volume-mute' : 'volume-high'} /></button>
                    {!compactControls && <div class="player-volume-flyout">
                        <input
                            data-focusable={focusable}
                            class="player-slider player-volume"
                            type="range"
                            min="0"
                            max="100"
                            step="1"
                            value={Math.round((muted ? 0 : volume) * 100)}
                            aria-label={t('Volume')}
                            onPointerDown={() => holdUntilRelease(false)}
                            onMouseDown={() => { if (!pointerEventsSupported) holdUntilRelease(false); }}
                            onInput={event => setPlayerVolume(Number((event.target as HTMLInputElement).value) / 100, false)}
                        />
                    </div>}
                </div>
                <div class="player-pop">
                    <button ref={settingsButtonRef} data-focusable={focusable} class={menu === 'settings' ? 'player-control active' : 'player-control'} type="button" aria-label={t('Playback settings')} aria-expanded={menu === 'settings'} onClick={() => chooseMenu('settings')}><PlayerIcon name="settings" /></button>
                    {menu === 'settings' && <div class="player-menu" style={menuPosition ? { position: 'fixed', left: `${menuPosition.left}px`, right: 'auto', bottom: `${menuPosition.bottom}px`, width: `${menuPosition.width}px`, maxHeight: `${menuPosition.maxHeight}px` } : undefined} role="dialog" aria-label={t('Playback settings')}>
                        <p class="player-menu-label">{t('Playback speed')}</p>
                        <div class="player-speed-row">
                            {PLAYER_SPEEDS.map(value => <button data-focusable={focusable} key={value} class={speed === value ? 'player-menu-item active' : 'player-menu-item'} aria-pressed={speed === value} type="button" onClick={() => { setSpeed(value); choosePreference({ speed: value }); withVideo(video => { video.playbackRate = value; }); reveal(); }}>{value}×</button>)}
                        </div>
                        <p class="player-menu-label">{t('Aspect ratio')}</p>
                        {([ [ 'contain', 'Original' ], [ 'cover', 'Zoom' ], [ 'fill', 'Stretch' ] ] as Array<[AspectFit, string]>).map(([ value, label ]) => <button data-focusable={focusable} key={value} class={fit === value ? 'player-menu-item active' : 'player-menu-item'} aria-pressed={fit === value} type="button" onClick={() => { setFit(value); choosePreference({ fit: value }); }}>{t(label)}</button>)}
                        {videoStream?.AspectRatio && <p class="player-menu-note">{t('Source frame {0}.', videoStream.AspectRatio)}</p>}
                        {playback?.versions && <>
                            <p class="player-menu-label">{t('Version')}</p>
                            {playback.versions.map(version => <button data-focusable={focusable} key={version.id} class={playback.mediaSourceId === version.id ? 'player-menu-item active' : 'player-menu-item'} aria-pressed={playback.mediaSourceId === version.id} type="button" disabled={switching || !onRenegotiate} onClick={() => {
                                if (playback.mediaSourceId === version.id) return;
                                rememberVersion(item?.SeriesId, version.name);
                                void renegotiate({ mediaSourceId: version.id, audioStreamIndex: undefined, subtitleStreamIndex: undefined }, message => setPlaybackError(message));
                            }}>{version.name}</button>)}
                        </>}
                        {!remoteTrailer && <><p class="player-menu-label">{t('Quality')}</p>
                        <div class="player-speed-row">
                            {BITRATE_CHOICES.map(choice => <button data-focusable={focusable} key={choice.value} class={(playback?.maxBitrate || 0) === choice.value ? 'player-menu-item active' : 'player-menu-item'} type="button" disabled={switching || !onRenegotiate} onClick={() => { if ((playback?.maxBitrate || 0) !== choice.value) void renegotiate({ maxBitrate: choice.value || undefined }, message => setPlaybackError(message)); }}>{t(choice.label)}</button>)}
                        </div>
                        <p class="player-menu-note">{t('{0} · {1}. The default quality is set under Playback preferences.', formatBitrate(diagnostics?.Bitrate || playback?.bitrate), describePlayMethod(playMethod, diagnostics))}</p>
                        <p class="player-menu-label">{t('Transcode reasons')}</p>
                        <p class="player-menu-note">{describeTranscode(diagnostics?.TranscodeReasons ?? playback?.transcodeReasons, playMethod === 'DirectPlay')}</p></>}
                    </div>}
                </div>
                {pipSupported && <button data-focusable={focusable} class={pip ? 'player-control active' : 'player-control'} type="button" aria-pressed={pip} aria-label={pip ? t('Exit picture-in-picture') : t('Picture-in-picture')} onClick={togglePictureInPicture}><PlayerIcon name={pip ? 'pip-exit' : 'pip'} /></button>}
                {fullscreenSupported && <button data-focusable={focusable} class="player-control" type="button" aria-label={fullscreen ? t('Exit fullscreen') : t('Fullscreen')} onClick={toggleFullscreen}><PlayerIcon name={fullscreen ? 'fullscreen-exit' : 'fullscreen'} /></button>}
            </div>
        </footer>
        {menu === 'chapters' && <aside class="player-drawer" role="dialog" aria-label={t('Chapters')}>
            <div class="player-drawer-head">
                <div><p class="eyebrow">{t('CHAPTERS')}</p><h2>{title}</h2></div>
                <button data-focusable="true" class="player-control" type="button" aria-label={t('Close chapters')} onClick={closeMenu}><PlayerIcon name="close" /></button>
            </div>
            <div class="player-episode-list">
                {chapters.map((chapter, position) => <button data-focusable="true" key={chapter.index} class={position === chapterIndex ? 'player-episode current' : 'player-episode'} type="button" onClick={() => { seekTo(chapter.start); closeMenu(); }}>
                    <span class="player-episode-art">{chapter.imageTag && api && item ? <img src={api.chapterImageUrl(item.Id, chapter.index, chapter.imageTag)} alt="" loading="lazy" /> : <span class="player-chapter-number">{position + 1}</span>}</span>
                    <span class="player-episode-copy"><strong>{chapter.name}</strong><small>{formatTime(chapter.start)}</small></span>
                </button>)}
            </div>
        </aside>}
        {menu === 'episodes' && <aside class="player-drawer" role="dialog" aria-label={t('Episodes')}>
            <div class="player-drawer-head">
                <div>
                    <p class="eyebrow">{t('EPISODES')}</p>
                    <h2>{item?.SeriesName || t('This series')}</h2>
                </div>
                <button data-focusable="true" class="player-control" type="button" aria-label={t('Close episodes')} onClick={closeMenu}><PlayerIcon name="close" /></button>
            </div>
            {seasonList.length > 1 && <div class="player-season-row">
                {seasonList.map(entry => <button data-focusable="true" key={entry.Id} class={entry.Id === seasonId ? 'player-season active' : 'player-season'} type="button" aria-pressed={entry.Id === seasonId} onClick={() => setSeasonId(entry.Id)}>{entry.Name || seasonLabel(entry.IndexNumber)}</button>)}
            </div>}
            <div class="player-episode-list">
                {episodeState === 'error' && <p class="player-menu-note">{t('Episodes could not be loaded.')}{' '}<button data-focusable="true" class="button secondary" type="button" onClick={() => { setEpisodeState('idle'); setEpisodesBySeason(current => ({ ...current })); }}>{t('Retry')}</button></p>}
                {episodeState === 'loading' && <p class="player-menu-note">{t('Loading episodes…')}</p>}
                {episodeState === 'ready' && !visibleEpisodes.length && <p class="player-menu-note">{t('No episodes in this season.')}</p>}
                {visibleEpisodes.map(episode => <button data-focusable="true" key={episode.Id} class={episode.Id === item?.Id ? 'player-episode current' : 'player-episode'} type="button" onClick={() => { if (episode.Id !== item?.Id) onPlayItemRef.current(episode); }}>
                    {api && <span class="player-episode-art">{<EpisodeThumb api={api} item={episode} />}</span>}
                    <span class="player-episode-copy">
                        <strong>{episode.IndexNumber !== undefined ? `${episode.IndexNumber}. ` : ''}{episode.Name}</strong>
                        {episode.RunTimeTicks ? <small>{t('{0} min', Math.round(episode.RunTimeTicks / 600000000))}</small> : null}
                    </span>
                </button>)}
            </div>
        </aside>}
    </div>;
}
