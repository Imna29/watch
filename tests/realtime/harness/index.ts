/**
 * Seam 1, the Watch Party simulation: the real coordinator and real devices
 * (`createRealtimeDevice`, as the browser builds them), wired through a fake
 * in-memory network on a fake clock the test advances.
 *
 * ```ts
 * const h = createHarness();
 * const laptop = h.device("giorgi");
 * const phone = h.device("mariam", { delayMs: 150 });
 * h.advance(SECOND);
 * expect(phone.presence.other?.online).toBe(true);
 * laptop.drop(); // the laptop's network silently goes away
 * ```
 *
 * A test device is what `createRealtimeDevice` returns (`client`, `presence`,
 * `watchParty`, `call`, ...) plus its own clock and network controls, and
 * its fake browser media for the Call (`media`: microphone, camera, tab
 * capture, peer connections). Code that awaits between timers (the Call's
 * media and peer connections) needs `await h.advanceAsync(ms)`, which lets
 * promises settle on the way.
 *
 * While the
 * device takes part in a Watch Party it shows the Watch Party player, as the
 * app's layout does: real party sync driving a fake Source player
 * (`device.partySync`, `device.player`). The Viewer in front of it uses the
 * Source's own controls through `device.player.controls` (play, pause,
 * seek, setSpeed, setVolume). In Tab Share the player shows the shared tab
 * instead (`device.tabShare`, and the tab tracks in `device.call.state`),
 * so there is no Source player.
 *
 * Watch Party scenarios run once per Syncable Source:
 *
 * ```ts
 * describe.each(syncableSourcesUnderTest())("on %s", (source) => {
 *   const h = createHarness({ syncableSource: source });
 *   const giorgi = h.device("giorgi");
 *   const mariam = h.device("mariam", { player: { loadMs: 5 * SECOND } });
 *   ...
 *   mariam.player!.controls.pause();
 *   h.advance(SECOND);
 *   expect(giorgi.player?.paused).toBe(true);
 * ```
 */
import type { Viewer } from "../../../models/Viewer";
import type { Clock } from "../../../realtime/clock";
import { createRealtimeDevice, type RealtimeDevice } from "../../../realtime/device";
import type { EpisodeGuide, ShowEpisodes } from "../../../realtime/watchParty/episodeGuide";
import { createPartySync, type PartySync } from "../../../realtime/watchParty/partySync";
import { canSetRate, WATCH_PARTY_SOURCES, type AdaptedSourceId } from "../../../realtime/watchParty/sources";
import { createFakeClock } from "./fakeClock";
import { createFakeHistory } from "./fakeHistory";
import { createFakeInvites } from "./fakeInvites";
import { createFakeMediaWorld, type FakeCallPlatform } from "./fakeMedia";
import { createFakeServer, type DeviceTraffic, type Link } from "./fakeNetwork";
import {
  createFakeFrame,
  fakePlayerSources,
  type FakeFrame,
  type FakePlayerOptions,
  type FakeSourcePlayer,
} from "./fakeSourcePlayers";

export const SECOND = 1000;

/** One-way network delay of a device unless the test says otherwise. */
const DEFAULT_DELAY_MS = 20;

export interface TestDeviceOptions {
  /** How far ahead this device's own clock is (negative: behind). */
  clockSkewMs?: number;
  /** One-way network delay, in milliseconds. */
  delayMs?: number;
  /** How the Source's player behaves on this device in a Watch Party. */
  player?: FakePlayerOptions;
}

export interface TestDevice extends RealtimeDevice, DeviceTraffic {
  readonly name: string;
  readonly viewer: Viewer;
  /** This device's own clock (skewed by `clockSkewMs`), on the harness's timeline. */
  readonly clock: Clock;
  /** Party sync, while this device shows the Watch Party player; null otherwise. */
  readonly partySync: PartySync | null;
  /** The Source's player in the Watch Party player, once it loaded something; null otherwise. */
  readonly player: FakeSourcePlayer | null;
  /** The Viewer presses "Click to resume" over the Watch Party player: a click in the page, then party sync resumes. */
  clickToResume(): void;
  /** This device's fake browser media: what its microphone and camera allow, and its peer connections. */
  readonly media: FakeCallPlatform;
  /** The Viewer closes the site on this device (or the browser tab, or the browser). */
  closeSite(): void;
  /**
   * The Viewer reloads the page: this page goes, and the returned one opens
   * in the same browser tab (the same Device: its device key, network and
   * clock), `takesMs` later. `player` changes how its Source's player
   * behaves; the rest of the options stay.
   */
  reload(options?: { takesMs?: number; player?: FakePlayerOptions }): TestDevice;
  /**
   * Changes this device's one-way network delay. Messages already on their
   * way keep theirs, so a shorter delay lets later messages overtake them.
   */
  setDelay(ms: number): void;
  /** This device's network silently stops carrying anything, both ways. */
  drop(): void;
  /** This device's network works again. */
  restore(): void;
}

/**
 * The Syncable Sources every Watch Party scenario runs on, once each:
 * `describe.each(syncableSourcesUnderTest())(..., (source) => createHarness({ syncableSource: source }))`.
 */
export function syncableSourcesUnderTest(): AdaptedSourceId[] {
  const faked = fakePlayerSources();
  const missing = WATCH_PARTY_SOURCES.filter((source) => !faked.includes(source));
  if (missing.length > 0) {
    throw new Error(`Add a fake player for ${missing.join(", ")} in tests/realtime/harness/fakeSourcePlayers.ts`);
  }
  return [...WATCH_PARTY_SOURCES];
}

/**
 * Whether the adapter of `source` can change the playback speed
 * (`canSetRate`; VidFast's cannot). Speed scenarios run only where it can:
 * `it.runIf(sourceCanSetRate(source))(...)`.
 */
export function sourceCanSetRate(source: AdaptedSourceId): boolean {
  return canSetRate(source);
}

export interface HarnessOptions {
  /** The Syncable Source Watch Parties use. */
  syncableSource?: AdaptedSourceId;
  /** The Syncable Sources a Watch Party may go on to after it, best first. Default: none. */
  fallbackSources?: readonly AdaptedSourceId[];
  /** TMDB's episode lists, by TV show id: what devices find when an episode ends. */
  shows?: Record<number, ShowEpisodes>;
}

export function createHarness({ syncableSource = "cinesrc", fallbackSources = [], shows = {} }: HarnessOptions = {}) {
  const clock = createFakeClock();
  const episodes: EpisodeGuide = {
    async episodesOf(tmdbId) {
      const show = shows[tmdbId];
      if (!show) throw new Error(`This test has no episodes of TV show ${tmdbId}.`);
      return structuredClone(show);
    },
  };
  const history = createFakeHistory();
  const invites = createFakeInvites();
  const server = createFakeServer(clock, {
    watchParty: { sources: [syncableSource, ...fallbackSources], history, invites },
  });
  const mediaWorld = createFakeMediaWorld();
  const counts: Partial<Record<Viewer, number>> = {};

  const harness = {
    clock,
    /** The server process: `stop()` and `start()` it to simulate a restart. */
    server,
    /** What the server recorded in the Viewers' History and episode progress. */
    history,
    /** What the server asked Relationship to notify the other Viewer of. */
    invites,

    /** Moves time forward; every device and the server act on the way. */
    advance(ms: number) {
      clock.advance(ms);
    },

    /** Like `advance`, letting promises settle on the way. */
    advanceAsync(ms: number) {
      return clock.advanceAsync(ms);
    },

    /** A new device of `viewer`, signed in and connecting. */
    device(viewer: Viewer, options: TestDeviceOptions = {}): TestDevice {
      counts[viewer] = (counts[viewer] ?? 0) + 1;
      const name = `${viewer}${counts[viewer]}`;
      const tab: Tab = {
        name,
        viewer,
        link: { delayMs: options.delayMs ?? DEFAULT_DELAY_MS, dropped: false },
        clock: clock.skewed(options.clockSkewMs ?? 0),
        pages: 0,
      };
      return openPage(tab, options.player);
    },
  };

  /** One page of the site in `tab`, signed in and connecting (after `opensInMs`). */
  function openPage(tab: Tab, playerOptions: FakePlayerOptions | undefined, opensInMs = 0): TestDevice {
    const { name, viewer, link, clock: deviceClock } = tab;
    tab.pages += 1;
    const traffic = { name, received: [], connectionAttempts: [] };
    // Each page has its own browser media.
    const media = mediaWorld.platformFor(tab.pages === 1 ? name : `${name}#${tab.pages}`, deviceClock);
    const device = createRealtimeDevice({
      url: "ws://watch.test/realtime",
      openSocket: server.socketsFor(viewer, link, traffic),
      clock: deviceClock,
      deviceKey: name,
      call: media,
    });
    if (opensInMs > 0) clock.setTimeout(() => device.client.start(), opensInMs);
    else device.client.start();

    // The Watch Party player, shown for `playerParty`, one per Watch Party (layouts/watchLayout.vue);
    // in Tab Share it shows the shared tab instead of a Syncable Source (components/watch/partyPlayer.vue).
    let partyPlayer: { partyId: string; frame: FakeFrame; partySync: PartySync } | null = null;
    function closePlayer() {
      partyPlayer?.partySync.destroy();
      partyPlayer?.frame.remove();
      partyPlayer = null;
    }
    device.watchParty.subscribe(() => {
      const playerParty = device.watchParty.playerParty;
      const shown = playerParty?.mode === "tab-share" ? null : playerParty;
      if (partyPlayer && partyPlayer.partyId !== shown?.id) closePlayer();
      if (shown && !partyPlayer) {
        const frame = createFakeFrame(deviceClock, playerOptions);
        const partySync = createPartySync({
          watchParty: device.watchParty,
          client: device.client,
          clock: deviceClock,
          frame,
          episodes,
        });
        partyPlayer = { partyId: shown.id, frame, partySync };
      }
    });

    return {
      ...device,
      name,
      viewer,
      clock: deviceClock,
      media,
      get partySync() {
        return partyPlayer?.partySync ?? null;
      },
      get player() {
        return partyPlayer?.frame.player ?? null;
      },
      received: traffic.received,
      connectionAttempts: traffic.connectionAttempts,
      clickToResume() {
        if (!partyPlayer) throw new Error(`${name} shows no Watch Party player to click.`);
        partyPlayer.frame.click();
        partyPlayer.partySync.resume();
      },
      closeSite() {
        device.client.stop();
      },
      reload({ takesMs = 0, player = playerOptions } = {}) {
        device.client.stop();
        closePlayer();
        return openPage(tab, player, takesMs);
      },
      setDelay(ms) {
        link.delayMs = ms;
      },
      drop() {
        link.dropped = true;
      },
      restore() {
        link.dropped = false;
      },
    };
  }

  return harness;
}

/** One browser tab of a test device: what stays when its page reloads. */
interface Tab {
  /** Also its device key. */
  name: string;
  viewer: Viewer;
  link: Link;
  clock: Clock;
  /** How many pages it has opened. */
  pages: number;
}

export type Harness = ReturnType<typeof createHarness>;
