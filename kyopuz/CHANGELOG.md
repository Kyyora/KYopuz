# What's new in KYopuz

One part for each version, newest first: at most eight plain lines, about what you notice. The app's Updates page and the
releases show these lines as they stand here. What is new in Kopuz itself is added to them by itself.

## 1.0.0-beta.9

### Better
- **Small changes inside the app**

## 1.0.0-beta.8

### Fixed
- **The cover behind the app looks like the cover again**: on bright covers, faces and white letters had turned into flat brown patches. Words stay as readable as before

## 1.0.0-beta.7

### New
- **The date beside every song** on Songs and Favorites: when it came into your library, or when you made it a favorite. Click the small calendar above it to sort, newest or oldest first

### Fixed
- **Windows' firewall no longer asks after every update**: it asks one last time for this version, and your answer stays
- **"Recently added" and "Most played" are the right way round**: they began with the oldest and the least played songs
- **The last word of a lyrics line no longer blinks** when the next line starts right after it

## 1.0.0-beta.6

### Better
- **No more hitch when the song changes**: the window used to stand still for up to half a second at every song, because it was painted anew from scratch. Now only its colours change
- **Words stay readable on bright covers**: a white or loud cover behind the app is toned down as far as the words need it, and dark covers stay as they are. Small grey words are clearer too

### Fixed
- **Closing the window no longer crashes the app** when "Keep running in the notification area" is on
- **Switches in the Legacy looks turn off again**: a click while the mouse moved a tiny bit turned them back at once
- **A crash when a menu or a tooltip closed under a moving mouse**, a fault in Windows' own part of the app

## 1.0.0-beta.5

### Better
- **Jellyfin songs on your iPhone and iPad come straight from this PC** when the same song is a file here. They start at once, and play even while Jellyfin is switched off

## 1.0.0-beta.4

### New
- **Your music on your iPhone and iPad**: the KYopuz app there plays this PC's songs through Tailscale, also while KYopuz is closed here. The switch, the address and the port are in Settings › General. If it was on in the old program, it stays on

### Better
- **It costs the PC next to nothing while no phone uses it**: the part that holds your library starts when a phone asks and leaves again five minutes after

## 1.0.0-beta.3

### New
- **All versions in one list**: Settings › Updates shows every version of KYopuz and of Kopuz with what was new in it, and lets you pick another one
- **A soft haze from the cover** behind the app instead of the whole picture. The picture is still there: Settings › Appearance, "How the cover shows"

### Better
- **One Update button** that brings the newest KYopuz and Kopuz together, and plain words instead of programmers' notes
- **The app's colour fits the cover**: it is the colour the cover has most of, no longer a tiny detail in it

### Fixed
- **Menus are sharp and as large as the rest of the app** when the interface size is not 100%: right-click menus, drop-down lists and tooltips
- **New versions of Kopuz arrive by themselves again**, with the whole app and not only its music engine

## 1.0.0-beta.2

### New
- **The Songs page**: shuffle mixes the list itself and plays it in the order you see, and every sort goes both ways
- **Lyrics+ has Looks**: seven ready styles, colours from the cover in the words and behind them, a glow and three new letter effects (Pop, Jelly, Neon)
- **Lyrics+ follows the singing better**: words light up even in songs only timed by line, two singers at once both light up, each on their own side; and lines you mark as shouted (the megaphone beside a line, or **S** while it is sung) slam in and shake
- **A sound visualizer in Lyrics+** that hears only your music: bars under the lyrics, or colours and a glow that pulse with the beat; press **F** for a frequency view that names the sounds that stick out, like harsh S and T sounds
- **One list of favorites** for this PC and Jellyfin: a song you favorite or remove on one side changes on the other too (Settings › Library, off until you turn it on)

### Better
- **A new look is there in about a second**, and the music plays on; **Settings open about twice as fast**; long lists stay where you are while Kopuz checks your songs; less work while other windows cover the app; and the Updates page shows what's new in Kopuz as Kopuz itself writes it

### Fixed
- **Discord shows the cover you see in the player**, when "Upload covers Discord can't reach" is on in Settings › Integrations
- **No more short loud burst** when a song goes on after you paused it; music sources all have their icon and a circle that stays green or red, and song lengths are no longer cut off

## 1.0.0-beta.1

### New
- **One app with several looks**: Kopuz, Windows and the looks of the old Kopuz Legacy, to choose in Settings › Appearance
- **Two updaters**: one for Kopuz, one for KYopuz, each with its own "ask me", "by itself" or "don't look"
- **One installer** for all of it, without administrator rights and without a separate Kopuz

### Better
- Lyrics+ is built into the app and comes with every version, so the two always fit together
- Every version is opened and tested automatically on GitHub, page by page and in every look, before you get it
- A version that does not start is taken back by itself, and your library with it when that is needed
