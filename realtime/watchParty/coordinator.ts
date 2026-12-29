/**
 * The Watch Party, on the server: the single authority over the one Watch
 * Party there can be at a time (ADR 0002). Devices send intents; every change
 * goes out to every device as the whole new shared state, with a growing
 * sequence number.
 */
import { z } from "zod";
import { WatchPlaylistItemType } from "../../models/apiModels/watch/Playlist";
import { VIEWERS, type Viewer } from "../../models/Viewer";
import type { SourceId } from "../../utils/sources";
import { tmdbIdNumberSchema } from "../../utils/tmdbId";
import { guardHandlers, type Device, type FeatureFactory, type MessageHandlers } from "../coordinator";
import type { DeviceKey } from "../connection/protocol";
import type { DeviceId, DeviceMessageType } from "../protocol";
import { titleRefSchema } from "../presence/coordinator";
import type { TitleRef } from "../presence/protocol";
import type {
  CancelNextEpisodeMessage,
  CancelWatchPartyMessage,
  Episode,
  JoinWatchPartyMessage,
  LeaveWatchPartyMessage,
  PlayerStatusMessage,
  StartWatchPartyMessage,
  TakeOverWatchPartyMessage,
  WatchPartyEndReason,
  WatchPartyState,
} from "./protocol";
import { changeMadeBy, takesPlaybackChanges, type ChangeEpisodeMessage } from "./protocol";
import { keepInStep, positionSchema } from "./drift";
import { afterEpisodeEnded, titleEndedSchema } from "./ending";
import { partyIdSchema, partyIntentSchema } from "./intentSchema";
import { afterEpisodeChange, afterPlaybackChange, episodeSchema, playbackSchema, sameEpisode } from "./sharedControls";
import {
  afterSourceFailed,
  afterSourceSwitch,
  noFailedSources,
  sourceHasFailed,
  sourceIdSchema,
  switchSourceSchema,
} from "./sourceFallback";
import { WATCH_PARTY_SOURCES } from "./sources";
import {
  afterTabShareStarted,
  canShareTab,
  exceptInTabShare,
  noTabShare,
  stopTabShareSchema,
  tabShareSchema,
} from "./tabShare";

/** The 3-2-1 before both players start. */
export const COUNTDOWN_MS = 3000;

/** What a Viewer watched in a Watch Party: a movie, or one episode of a TV show. */
export interface HistoryEntry {
  title: TitleRef;
  episode: Episode | null;
}

/**
 * Where the Watch Party records what each Viewer watched: their History,
 * and for an episode their episode progress too. The server's writes to the
 * database (`server/utils/watchPartyHistory.ts`); a fake in tests.
 * Recording must never hold up or break the Watch Party: the port deals
 * with its own failures, and a rejection is only logged.
 */
export interface HistoryPort {
  record(viewer: Viewer, entry: HistoryEntry): void | Promise<void>;
}

/** A Watch Party that both Viewers have joined. Times are the server's, in milliseconds since the epoch. */
export interface JoinedParty {
  id: string;
  title: TitleRef;
  startedAt: number;
  /** Null while it goes on. */
  endedAt: number | null;
}

/**
 * Tells what becomes of a Watch Party outside the site. The server's tells
 * Relationship, the Viewers' other app (`server/relationship/news.ts`); a
 * fake in tests. It must never hold up or break the Watch Party either: a
 * rejection is only logged.
 */
export interface NewsPort {
  /** `starter` waits for the other Viewer, who may not have the site open. */
  invited(starter: Viewer, title: TitleRef): void | Promise<void>;
  /** Both Viewers are in `party`, or it is over. */
  joined(party: JoinedParty): void | Promise<void>;
}

export interface WatchPartyOptions {
  /** The Syncable Sources a Watch Party uses, best first; by default, every one with an adapter. */
  sources?: readonly SourceId[];
  history: HistoryPort;
  news: NewsPort;
}

const startSchema = z
  .object({
    type: z.literal("watchParty:start"),
    // The id goes into Postgres `integer` columns (History, episode progress).
    title: titleRefSchema.extend({ tmdbId: tmdbIdNumberSchema }),
    episode: episodeSchema.nullable(),
    replacing: partyIdSchema.nullable(),
  })
  // A movie has no episode; a TV show is always watched one episode at a time.
  .refine(({ title, episode }) => (title.contentType === WatchPlaylistItemType.MOVIE) === (episode === null));

const playerStatusSchema = partyIntentSchema("watchParty:player").extend({
  status: z.enum(["ready", "failed"]),
  episode: episodeSchema.nullable(),
  source: sourceIdSchema,
});

const changeEpisodeSchema = partyIntentSchema("watchParty:episode").extend({ episode: episodeSchema });

/**
 * The intents any device of a Viewer may send: starting a Watch Party,
 * joining or taking it over, and cancelling (`mayEnd` has its own rule).
 * Every other Watch Party intent (the player's status, playback) counts only
 * from the device the Viewer takes part from: see `onlyFromActiveDevices`.
 */
const FROM_ANY_DEVICE: ReadonlySet<DeviceMessageType> = new Set([
  "watchParty:start",
  "watchParty:join",
  "watchParty:takeOver",
  "watchParty:cancel",
]);

/** Runs a port's work, whose failure, thrown or rejected, is only logged. */
async function logFailure(message: string, work: () => void | Promise<void>) {
  try {
    await work();
  } catch (error) {
    console.error(message, error);
  }
}

export function watchParty({ sources = WATCH_PARTY_SOURCES, history, news }: WatchPartyOptions): FeatureFactory {
  if (sources.length === 0) throw new Error("A Watch Party needs at least one Syncable Source.");

  /** Both Viewers now watch the Watch Party's Title: record it for each. */
  function recordForBoth({ title, episode }: WatchPartyState) {
    for (const viewer of VIEWERS) {
      void logFailure(`Failed to record ${viewer}'s Watch Party History`, () =>
        history.record(viewer, { title, episode }),
      );
    }
  }

  /** Both Viewers are in the Watch Party since `startedAt`, and until `endedAt` once it is over. */
  function tellOfJoined({ id, title }: WatchPartyState, startedAt: number, endedAt: number | null) {
    void logFailure(`Failed to tell of Watch Party ${id}`, () => news.joined({ id, title, startedAt, endedAt }));
  }

  return (context) => {
    let party: WatchPartyState | null = null;
    /** When the other Viewer joined the current Watch Party; null while it waits for them. */
    let joinedAt: number | null = null;
    /** The devices whose player has the current Watch Party's Title loaded. */
    let readyDevices = new Set<DeviceId>();
    /**
     * The Device (by key) of each Viewer's active device: when it comes back
     * on a new connection, it takes part again from there (`rejoin`).
     */
    let activeDeviceKeys: Partial<Record<Viewer, DeviceKey>> = {};
    let seq = 0;
    let partyCount = 0;

    /** Tells every device about the change, numbered after every earlier one. */
    function publish(next: Omit<WatchPartyState, "seq">) {
      party = { ...next, seq: ++seq };
      for (const device of context.devices()) {
        context.send(device.id, { type: "watchParty", party });
      }
    }

    const inStep = keepInStep({ context, party: () => party, publish, end });

    /** Ends the Watch Party for both Viewers; devices hear why, then it is gone. */
    function end(reason: WatchPartyEndReason, by: Viewer) {
      if (!party) return;
      publish({ ...party, phase: { name: "ended", reason, by }, lastChangeBy: by });
      if (joinedAt !== null) tellOfJoined(party, joinedAt, context.now());
      joinedAt = null;
      party = null;
      readyDevices = new Set();
    }

    /**
     * Whether `device` may end the Watch Party: the device a Viewer takes
     * part from, or, while it still waits, any device of the starter.
     */
    function mayEnd(device: Device, current: WatchPartyState) {
      if (current.activeDevices[device.viewer] === device.id) return true;
      return current.phase.name === "inviting" && device.viewer === current.starter;
    }

    /** `device` becomes its Viewer's active device: returns its id for `activeDevices`. */
    function makeActive(device: Device) {
      activeDeviceKeys[device.viewer] = device.key;
      return device.id;
    }

    /**
     * Whether `device`, just connected, takes part in the Watch Party in
     * place of its Viewer's active device: it is that Device, back on a new
     * connection (it reconnected, or its page reloaded); or the Watch Party
     * waits for its Viewer, whose active device is gone.
     */
    function rejoins(device: Device, current: WatchPartyState) {
      const active = current.activeDevices[device.viewer];
      if (active === null || active === device.id) return false;
      const { phase } = current;
      const waitedFor = phase.name === "waiting" && phase.viewer === device.viewer && phase.reason === "disconnected";
      return activeDeviceKeys[device.viewer] === device.key || waitedFor;
    }

    /** `device` takes part again in its Viewer's place, at the shared position. */
    function rejoin(device: Device, current: WatchPartyState) {
      // A reloaded page loads its player anew, and reports when it has.
      readyDevices.delete(current.activeDevices[device.viewer]!);
      publish({
        ...current,
        ...inStep.rejoined(current, device.viewer),
        activeDevices: { ...current.activeDevices, [device.viewer]: makeActive(device) },
      });
    }

    /**
     * A Viewer who takes part from one device joins from `device`, which
     * becomes their active device. The device it took over from sees that in
     * the shared state and stops its player. Playback goes on undisturbed:
     * the new device's player starts at the shared position.
     */
    function takeOver(device: Device, current: WatchPartyState) {
      const previous = current.activeDevices[device.viewer];
      if (previous === null || previous === device.id) return;
      // The new device's player has yet to load: it reports when it has.
      readyDevices.delete(previous);
      publish({ ...current, activeDevices: { ...current.activeDevices, [device.viewer]: makeActive(device) } });
    }

    /**
     * The one guard against devices that do not take part: every intent but
     * those in `FROM_ANY_DEVICE` is ignored unless it comes from its
     * Viewer's active device. So nothing a device sends after another device
     * took over from it (or before its player closed) changes the Watch
     * Party. A new intent is guarded unless listed there.
     */
    function onlyFromActiveDevices(handlers: MessageHandlers): MessageHandlers {
      return guardHandlers(
        handlers,
        (type) => !FROM_ANY_DEVICE.has(type),
        (from) => party?.activeDevices[from.viewer] === from.id,
      );
    }

    /** Starts the 3-2-1 once both Viewers' players have loaded the Title. */
    function startCountdownWhenReady() {
      if (party?.phase.name !== "countdown" || party.phase.endsAt !== null) return;
      const active = Object.values(party.activeDevices);
      if (!active.every((device) => device !== null && readyDevices.has(device))) return;
      const endsAt = context.now() + COUNTDOWN_MS;
      publish({
        ...party,
        phase: { name: "countdown", endsAt },
        anchor: { ...party.anchor, serverTime: endsAt, playing: true },
      });
    }

    /**
     * Both Viewers move to another episode: the one `by` chose, or (with
     * `by` null) the next one once its countdown is over. Both players load
     * it anew and report when they have; the 3-2-1 then starts it.
     */
    function moveToEpisode(current: WatchPartyState, episode: Episode, by: Viewer | null) {
      readyDevices = new Set();
      publish({
        ...current,
        ...afterEpisodeChange(current, episode, context.now()),
        ...(by && changeMadeBy(current, by, { kind: "episode", episode })),
      });
      recordForBoth({ ...current, episode });
    }

    return {
      connected(device) {
        if (party && rejoins(device, party)) rejoin(device, party);
        else context.send(device.id, { type: "watchParty", party });
      },

      disconnected(device) {
        inStep.disconnected(device);
      },

      tick() {
        if (party?.phase.name === "countdown" && party.phase.endsAt !== null && context.now() >= party.phase.endsAt) {
          publish({ ...party, phase: { name: "playing" } });
        }
        if (party?.phase.name === "next-episode" && context.now() >= party.phase.at) {
          moveToEpisode(party, party.phase.next, null);
        }
        inStep.tick();
      },

      handlers: onlyFromActiveDevices(exceptInTabShare(() => party, {
        "watchParty:start": {
          schema: startSchema satisfies z.ZodType<StartWatchPartyMessage>,
          handle(from, { title, episode, replacing }) {
            if (party) {
              // Only one Watch Party at a time: the Viewer chooses to join it or to replace it.
              if (replacing !== party.id) {
                context.send(from.id, { type: "watchParty:alreadyStarted", party });
                return;
              }
              end("replaced", from.viewer);
            }
            const now = context.now();
            const activeDevices = Object.fromEntries(VIEWERS.map((viewer) => [viewer, null])) as Record<
              Viewer,
              DeviceId | null
            >;
            activeDeviceKeys = {};
            activeDevices[from.viewer] = makeActive(from);
            readyDevices = new Set();
            publish({
              id: `${now.toString(36)}-${++partyCount}`,
              starter: from.viewer,
              title,
              episode,
              source: sources[0]!,
              ...noFailedSources(),
              ...noTabShare(),
              phase: { name: "inviting" },
              anchor: { position: 0, serverTime: now, playing: false, rate: 1 },
              lastChangeBy: from.viewer,
              lastChange: null,
              activeDevices,
            });
            void logFailure(`Failed to send ${from.viewer}'s Watch Party invite`, () =>
              news.invited(from.viewer, title),
            );
          },
        },

        "watchParty:join": {
          schema: partyIntentSchema("watchParty:join") satisfies z.ZodType<JoinWatchPartyMessage>,
          handle(from, { partyId }) {
            if (party?.id !== partyId || party.phase.name !== "inviting" || from.viewer === party.starter) return;
            publish({
              ...party,
              phase: { name: "countdown", endsAt: null },
              lastChangeBy: from.viewer,
              activeDevices: { ...party.activeDevices, [from.viewer]: makeActive(from) },
            });
            recordForBoth(party);
            joinedAt = context.now();
            tellOfJoined(party, joinedAt, null);
            startCountdownWhenReady();
          },
        },

        "watchParty:takeOver": {
          schema: partyIntentSchema("watchParty:takeOver") satisfies z.ZodType<TakeOverWatchPartyMessage>,
          handle(from, { partyId }) {
            if (party?.id === partyId) takeOver(from, party);
          },
        },

        "watchParty:player": {
          schema: playerStatusSchema satisfies z.ZodType<PlayerStatusMessage>,
          handle(from, { partyId, status, episode, source }) {
            if (party?.id !== partyId || !sameEpisode(episode, party.episode) || source !== party.source) return;
            if (status === "failed") {
              // Source fallback: both Viewers are offered the next Syncable Source.
              const failed = afterSourceFailed(party, sources);
              if (failed) publish({ ...party, ...failed });
              return;
            }
            if (sourceHasFailed(party)) return;
            readyDevices.add(from.id);
            startCountdownWhenReady();
          },
        },

        "watchParty:cancel": {
          schema: partyIntentSchema("watchParty:cancel") satisfies z.ZodType<CancelWatchPartyMessage>,
          handle(from, { partyId }) {
            if (party?.id === partyId && mayEnd(from, party)) end("cancelled", from.viewer);
          },
        },

        // Shared controls: play, pause, seek or speed (from the active device, as `onlyFromActiveDevices` ensures).
        "watchParty:playback": {
          schema: playbackSchema,
          handle(from, { partyId, change }) {
            if (party?.id !== partyId || !takesPlaybackChanges(party.phase)) return;
            publish({
              ...party,
              ...afterPlaybackChange(party, change, context.now()),
              ...changeMadeBy(party, from.viewer, change),
            });
          },
        },

        // Shared controls: another episode, once both Viewers are in (while it waits, the starter starts anew).
        "watchParty:episode": {
          schema: changeEpisodeSchema satisfies z.ZodType<ChangeEpisodeMessage>,
          handle(from, { partyId, episode }) {
            if (party?.id !== partyId || party.phase.name === "inviting" || party.episode === null) return;
            if (!sameEpisode(episode, party.episode)) moveToEpisode(party, episode, from.viewer);
          },
        },

        // The player reached the end: "Next episode in 10s" for both (`./ending.ts`), or, after a
        // movie or the show's final episode, the Watch Party is over.
        "watchParty:ended": {
          schema: titleEndedSchema,
          handle(from, { partyId, episode, position, next }) {
            if (party?.id !== partyId || !takesPlaybackChanges(party.phase) || !sameEpisode(episode, party.episode)) return;
            if (party.episode && next) publish({ ...party, ...afterEpisodeEnded(party, position, next, context.now()) });
            else end("finished", from.viewer);
          },
        },

        // "Cancel" on "Next episode in 10s": both stay at the end of the episode, paused.
        "watchParty:cancelNext": {
          schema: partyIntentSchema("watchParty:cancelNext") satisfies z.ZodType<CancelNextEpisodeMessage>,
          handle(from, { partyId }) {
            if (party?.id !== partyId || party.phase.name !== "next-episode") return;
            publish({
              ...party,
              phase: { name: "paused" },
              ...changeMadeBy(party, from.viewer, { kind: "next-cancelled" }),
            });
          },
        },

        // The Viewer closed the player: the other keeps watching alone or stops (while it waits: cancelled).
        "watchParty:leave": {
          schema: partyIntentSchema("watchParty:leave") satisfies z.ZodType<LeaveWatchPartyMessage>,
          handle(from, { partyId }) {
            if (party?.id === partyId) end(party.phase.name === "inviting" ? "cancelled" : "left", from.viewer);
          },
        },

        // Source fallback: another Syncable Source, the one offered or any other.
        "watchParty:source": {
          schema: switchSourceSchema,
          handle(from, { partyId, source }) {
            if (party?.id !== partyId || source === party.source || !sources.includes(source)) return;
            // Both players load the new Source, and report when they have.
            readyDevices = new Set();
            publish({
              ...party,
              ...afterSourceSwitch(party, source, context.now()),
              ...changeMadeBy(party, from.viewer, { kind: "source", source }),
            });
          },
        },

        // Staying in step: where the device's player is (from the active device, as `onlyFromActiveDevices` ensures).
        "watchParty:position": {
          schema: positionSchema,
          handle(from, report) {
            inStep.reported(from, report);
          },
        },

        // Tab Share (`./tabShare.ts`): the Viewer shares their tab over the Call, or plays another Source in it.
        "watchParty:tabShare": {
          schema: tabShareSchema,
          handle(from, { partyId, source, sound }) {
            if (party?.id !== partyId || !canShareTab(party, from.viewer)) return;
            publish({
              ...party,
              ...afterTabShareStarted(party, { sharer: from.viewer, source, sound }, context.now()),
              lastChangeBy: from.viewer,
            });
          },
        },

        // Either Viewer stops the Tab Share: both players load the Syncable Source again, and report when they have.
        "watchParty:stopTabShare": {
          schema: stopTabShareSchema,
          handle(from, { partyId }) {
            if (party?.id !== partyId || party.mode !== "tab-share") return;
            readyDevices = new Set();
            publish({
              ...party,
              ...noTabShare(),
              ...changeMadeBy(party, from.viewer, { kind: "tab-share-stopped" }),
            });
          },
        },
      })),
    };
  };
}
