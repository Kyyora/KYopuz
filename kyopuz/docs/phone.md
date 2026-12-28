# The connection for the iPhone and iPad app

`KYopuz.exe phone serve` (`kyopuz/helper/src/phone/`) lets the KYopuz app on an iPhone or iPad use this PC's library. The
switch is in Settings › General. This page is what the phone app can rely on; change it here first.

## Where and who

- One port, 8787, on this PC's Tailscale IPv4 address and on nothing else. HTTP/1.1 and HTTP/2 without TLS (Tailscale
  encrypts). The address is followed when it changes or when Tailscale comes back.
- No password: every device in the owner's Tailscale network gets in. An `Authorization` header is ignored.
- The name in `Host` must be an address, a name without dots or one ending in `.ts.net`. That keeps web pages out.

## What it answers

| Request | Answer |
| --- | --- |
| gRPC `/kmh.bridge.v1.Bridge/Info` | `1` version of KYopuz, `2` version of Kopuz, `3` oldest phone app that still fits. Needs no service, so it is the first thing to ask |
| gRPC `/kopuz.v1.Kopuz/*` | Kopuz's own API (`shared/proto/proto/kopuz.proto`), passed on byte for byte, streams too. Code 14: the service can't be reached, try again. Code 7: only at the PC itself |
| `GET`, `HEAD /v1/audio/<key>` | The song's file as it is, with `Range`. The key is a track's key, percent-encoded. 415: not playable from here, 416: outside the file, 404: the file is gone, 502: Jellyfin or the service can't be reached |
| `GET /v1/lyrics/files/<key>?song=<id>` | `{"files":[{name, ext, text}], "chosen": {id, name, text, durationMs} or null}`. `song` may come up to eight times: Lyrics+'s names for the song, best first. `/v1/lyrics/files/none` is always 200 and tells that this exists |
| `POST /v1/played` | `{"key", "event": "start", "progress" or "stop", "positionMs"}` → 204 at once. Told on to Jellyfin and shown on Discord while the app on the PC is closed |

Refused with code 7 is what puts programs on the PC, changes its settings, has to do with sign-ins or deletes files: the
list is `HERE_ONLY` in `server.rs`. A new call the phone app needs may have to come off it.

## What keeps it light

- It waits for Windows to tell of a connection or an address and never looks by itself: no processor time at rest, about
  3 MB of memory.
- Kopuz's service (over 100 MB) starts with the first call that needs it, in under a second, and leaves five minutes after
  the last one. An open `Subscribe` keeps it. **So close `Subscribe` when the phone app goes to the background.**
- Songs do not wake the service once the folders are known.
- A Jellyfin song comes straight from the disk when it is here too: first looked for in the library by title, album and
  length, which also works while Jellyfin is off, then by the path Jellyfin names. Only what is left goes through Jellyfin,
  and a Jellyfin that does not answer is left alone for 20 seconds.
- Ask for songs in parts over one connection that stays open; HTTP/2 calls all fit in one connection too.

## With the app on the PC

The app makes sure on every start that the connection is of its own version (`phone keep`) and that it starts with Windows
(`HKCU\…\Run`, "KYopuz phone"). When the app opens, it ends a service that was started for a phone and starts its own; calls
under way fail with code 14 or 13, and the next one works.
