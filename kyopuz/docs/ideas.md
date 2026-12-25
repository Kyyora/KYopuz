# Ideas for KYopuz

Ideas that are open, with how hard each one is and what it needs. "Done" ones are in the app.
Where an idea comes from ivLyrics (the Spotify add-on Lyrics+ follows), it says so. Nothing here
copies its code, and nothing may use its servers: they only allow their own app.

## Lyrics+: done

- **Looks**: seven ready styles (Classic, Spotlight, Cover colours, Calm, Neon night, Party, One line), each a small playing card
  in Settings › Appearance. Change any setting afterwards and the look turns "Custom".
- **Colour and glow of the sung words** (Appearance › Colour), or the main colour of the song's cover. For that the
  helper hands Lyrics+ the cover (`kopuz.library.artwork`), which the next ideas can use too.
- **Moving colours behind the lyrics**, from the cover (Appearance › Colour › Background). Off unless chosen; only
  transforms move, and they stand still when Motion is off.
- **A sound visualizer** (Appearance › Colour): bars under the lyrics, or the moving colours and the glow pulse with
  the beat. The helper listens to Kopuz's own sound (no other program's) only while the lyrics are on screen and
  a song plays, and hands Lyrics+ 24 levels about 30 times a second (`kopuz.audio`).
- **Three new letter effects**: Pop, Jelly, Neon.
- **Shouted lines**: marked by hand (the megaphone beside a line, or S while it is sung), kept with the song. They slam in,
  shake and glow. Finding them by themselves needs the voice alone: in the whole mix of "A" by SiM neither loudness,
  brightness nor noise told the three shouted lines from the others.
- **Words light up in songs only timed by line**: the words get a guessed pace by their syllables. It can be turned
  off in Appearance › Karaoke. The source line at the bottom says "words guessed".
- **Pause dots in more songs**: a long empty timed line (how most LRC files write a pause) shows the dots, and the
  dots fill one by one as the next line comes nearer.
- **Frequency view** (F, or Frequencies on the side): 120 bands of a twelfth of an octave from the helper (only while
  it is open), the song's average, peaks held for a moment, and up to three "spots" that keep sticking out, named
  (Boom, Mud, Honk, Harsh, S and T, Fizz) with their frequency, to cut in an equalizer outside.
- **Two singers at once**: a line still sung when the next starts stays lit with it. TTML singers (`ttm:agent`) now
  put the second singer on the other side.

## Lyrics+: next, small

| Idea | From | Notes |
|---|---|---|
| A separate font, size and colour for the translation and the pronunciation | ivLyrics | Sizes and see-through already there; add colour and font |
| An outline or a shadow under the words, for bright album covers | ivLyrics | CSS only |
| Singers in a duet in two colours | ivLyrics | The lyrics know which singer sings; the sides are done |
| A keyboard shortcut for every button on the right | ivLyrics | `kopuz.keys.bind` is there |
| Show the next line early, faded, a moment before it is sung | | View only |

## Lyrics+: next, medium

| Idea | From | Notes |
|---|---|---|
| **Share a line as a picture**: the line, the cover and the song name, copied or saved as an image | ivLyrics | A canvas in Lyrics+ with `kopuz.library.artwork`; saving the picture needs a small helper call (no clipboard for pictures in the page) |
| Furigana: small readings above Japanese kanji | ivLyrics | The AI providers can write them; drawn as ruby text |
| A first-start guide: language, look, translation | ivLyrics | Three steps over the settings window |
| Song notes: what the song is about, from the AI provider | ivLyrics | One more AI request, shown in a side panel |

## Lyrics+: next, large

| Idea | From | Notes |
|---|---|---|
| The real sound in the full player's own bars too | | Those bars are Kopuz's and made up. A one-line hook in `NowPlayingView` could ask KY for the helper's levels |
| Letters that hop on the beat | ivLyrics | The levels are there now (`kopuz.audio`) |
| Lyrics on the desktop, above other windows | ivLyrics (Overlay) | A small window of its own in `apps/winui/KY` |
| Kinetic lyrics: one or two big words at a time, full screen | ivLyrics (Motion) | A new view mode in Lyrics+ |
| Better word timing from the sound itself | ivLyrics | Finds where the voice starts; heavy, so only on request |

## Speed (a check by Gemini, 25 Dec)

Done in our code: the visualizer and the moving colours rest while other windows cover the app; silence is sent once;
the cover check on every layout pass is shared per frame; the covered-window check slows down once covered; a blurred
background asks for a small cover; Discord covers already sent are not read again.

In Kopuz's code, so not ours to change (one-line hooks only): every start of the engine reads the tags of every song
in the folders again, four at a time, with no "unchanged" check (`daemon/reader/src/scanner.rs`,
`daemon/core/src/folder_scan.rs`); a small cover file shown large is read from the disk again each time instead of kept
(`daemon/core/src/artwork.rs`); Jellyfin covers are fetched again every week though their address says they did not
change; artist photos are looked for again 20 s after every start.

## Not for us

- Video backgrounds and shared timing data: they need ivLyrics' own servers, which forbid other apps.

## Beyond Lyrics+ (from the other thread, untested)

Full-screen "now playing" with slow colours from the cover; a monthly and yearly "your music" page from the play
counts; search a song by a line of its lyrics; a mini player with the current line; a sleep timer that fades out;
the current lyric line on the Discord card (Discord allows about 5 changes in 20 seconds).
