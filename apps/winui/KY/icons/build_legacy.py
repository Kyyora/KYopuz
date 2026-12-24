"""Builds the fonts of the Legacy looks: ../KyLegacyIcons.ttf, ../KyMono.ttc and ../KyRoboto.ttc.

python build_legacy.py <the old app's kopuz/assets folder>

The icons are Font Awesome 6 Free's (SIL OFL 1.1) under the Segoe codes this app asks for, as build.py does with Lucide's;
a code missing here falls back to Lucide and then to Segoe. The two text fonts are the old app's own files, the alphabets
of each weight put together again and all weights in one collection, so that bold is drawn and not smeared.
"""
import re, sys, tempfile
from pathlib import Path
from fontTools.fontBuilder import FontBuilder
from fontTools.merge import Merger, Options as Merging
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.ttLib.ttCollection import TTCollection
from fontTools.subset import Subsetter, Options

# A name with "~" is the outlined form, one with "@" a company's sign.
CODES = """
E80F house|E8F1 book|E774 compass|EC05 radio|EB51 heart~|EB52 heart|E721 magnifying-glass|E713 gear|E9D9 chart-simple|E896 download|E753 server
F140 trash-can|F141 forward-step|F142 list-ul|E8FD list|E90B list|E8BD microphone|E7F5 plug|E767 volume-high|E995 volume-high|E994 volume-low|E993 volume-low|E992 volume-off|E74F volume-xmark
E712 ellipsis-vertical|E740 up-right-and-down-left-from-center|E73F down-left-and-up-right-to-center|E944 compress|E768 play|F5B0 play|E769 pause|E892 backward-step|E893 forward-step|E8B1 shuffle|E8EE repeat|E8ED repeat
E76B chevron-left|E76C chevron-right|E70D chevron-down|E70E chevron-up|E711 xmark|E894 xmark|E73E check|E710 plus|E738 minus|E74D trash|E70F pen|E8AC pen
E8D6 music|EC4F music|E93C compact-disc|E77B user|E8EC tag|E81C clock-rotate-left|E823 clock~|E708 moon|E706 sun|E916 stopwatch|E8CB arrow-down-short-wide|E72C rotate|E895 rotate|E777 rotate
E72B arrow-left|E72A arrow-right|E74A arrow-up|E71B link|E72D share-nodes|E8C8 copy|E8E1 thumbs-up|E8E0 thumbs-down|E734 star~|E735 star|E946 circle-info|E783 circle-xmark|E7BA triangle-exclamation|E897 circle-question
E93E tower-broadcast|E9E9 sliders|E9F5 wave-square|E9D2 wave-square|EC4A gauge-high|E945 bolt|E7F6 headphones|E7F4 display|EC15 chromecast@|E702 bluetooth-b@|E701 wifi|E968 network-wired|E703 satellite-dish
E8B7 folder|E838 folder-open|E8F4 bookmark|E8DE folder-plus|E8E5 file-arrow-up|E898 upload|E958 compact-disc|EDA2 hard-drive|E7C3 window-maximize|E7E7 bell|E8F2 comment|E902 users|E8FA user-plus|E8F8 user-minus|E748 circle-user|F3B1 right-from-bracket|E8AB right-left
E790 palette|E771 paintbrush|E7E8 power-off|E765 keyboard|E8D2 font|E8C1 language|E8B8 wand-magic-sparkles|E8B9 image|E91B image|E81E window-maximize|E8A3 magnifying-glass-plus|E72E lock|E720 microphone|E718 thumbtack|E7A7 rotate-left|E7BE wand-magic-sparkles|EA86 puzzle-piece|EBE8 bug|F0E2 paintbrush|ED3C rotate-right|ED3B rotate-left
"""

assets = Path(sys.argv[1]); fonts = assets / "fonts"; here = Path(__file__).parent.parent


def rename(font, family, weight=None):
    """The family's own names are reserved or shared: ours never meets one that is installed on the PC."""
    style = {None: "Regular", 400: "Regular", 500: "Medium", 600: "SemiBold", 700: "Bold", 800: "ExtraBold"}[weight]
    plain = weight in (None, 400, 700)
    names = font["name"]; keep = {r.nameID: str(r) for r in names.names if r.nameID in (0, 13, 14)}
    names.names = []
    said = {**keep, 1: family if plain else f"{family} {style}", 2: style if plain else "Regular", 3: f"{family} {style}", 4: f"{family} {style}", 5: "Version 1.0",
            6: f"{family}-{style}".replace(" ", "")}
    if not plain: said |= {16: family, 17: style}
    for number, text in said.items(): names.setName(text, number, 3, 1, 0x409)


# ---- the icons ----
points = {}
for names, code in re.findall(r"([^{}]+)\{content:\"\\([0-9a-f]+)\"\}", (assets / "fontawesome.css").read_text(encoding="utf-8")):
    for name in re.findall(r"\.fa-([a-z0-9-]+):before", names): points[name] = int(code, 16)
sheets = {"": TTFont(fonts / "fa-solid-900.woff2"), "~": TTFont(fonts / "fa-regular-400.woff2"), "@": TTFont(fonts / "fa-brands-400.woff2")}
font = sheets[""]; glyf, hmtx, wanted = font["glyf"], font["hmtx"], {}
for entry in CODES.replace("\n", "|").split("|"):
    if not entry.strip(): continue
    code, name = entry.split(); kind = name[-1] if name[-1] in "~@" else ""; name = name.rstrip("~@")
    sheet = sheets[kind]; glyph = sheet.getBestCmap().get(points.get(name, -1))
    if glyph is None: sys.exit(f"Font Awesome has no '{name}'")
    if kind:
        own = f"ky.{name}"
        pen = TTGlyphPen(None); sheet.getGlyphSet()[glyph].draw(pen); glyf[own] = pen.glyph(); hmtx[own] = sheet["hmtx"][glyph]; glyph = own
    wanted[int(code, 16)] = glyph
font.setGlyphOrder(list(dict.fromkeys(font.getGlyphOrder() + list(glyf.glyphs))))
for table in font["cmap"].tables:
    if table.isUnicode(): table.cmap = dict(wanted)
options = Options(); options.layout_features = []; options.name_IDs = ["*"]; options.notdef_outline = True
subset = Subsetter(options); subset.populate(unicodes=list(wanted)); subset.subset(font)
# Put together anew: Windows does not take the file as Font Awesome's own tables leave it.
drawn, order = font.getGlyphSet(), font.getGlyphOrder(); shapes, widths = {}, {}
for name in order:
    pen = TTGlyphPen(None); drawn[name].draw(pen); shapes[name] = pen.glyph(); shapes[name].recalcBounds(None)
    widths[name] = (font["hmtx"][name][0], getattr(shapes[name], "xMin", 0))
made = FontBuilder(font["head"].unitsPerEm, isTTF=True)
made.setupGlyphOrder(order); made.setupCharacterMap({code: name for code, name in font.getBestCmap().items()}); made.setupGlyf(shapes); made.setupHorizontalMetrics(widths)
# A drawing of Font Awesome's stands between -64 and 448 of its 512: that is the line box, so it sits in the middle.
made.setupHorizontalHeader(ascent=448, descent=-64); made.setupOS2(version=4, sTypoAscender=448, sTypoDescender=-64, sTypoLineGap=0, usWinAscent=448, usWinDescent=64, usWeightClass=400, fsSelection=192)
made.setupNameTable({}); made.setupPost(keepGlyphNames=False)
for record in font["name"].names:
    if record.nameID in (0, 13, 14): made.font["name"].names.append(record)
font = made.font
rename(font, "KY Legacy Icons"); target = here / "KyLegacyIcons.ttf"; font.save(target); print(target.name, len(wanted), "icons,", target.stat().st_size, "bytes")


# ---- the words ----
# A browser draws 600 with the bold ones where there is no semibold, and so did the old app; Windows would take the medium.
def collect(stem, family, weights, alphabets, target):
    whole = TTCollection()
    with tempfile.TemporaryDirectory() as folder:
        for weight in weights:
            parts = []
            for alphabet in alphabets:
                part = TTFont(fonts / f"{stem}-{alphabet}-{700 if weight == 600 else weight}-normal.woff2")
                # The first alphabet that has a letter keeps it.
                for tag in ("GSUB", "GPOS", "GDEF", "STAT", "fpgm", "prep", "cvt ", "gasp"):
                    if tag in part: del part[tag]
                file = Path(folder) / f"{weight}-{alphabet}.ttf"; part.flavor = None; part.save(file); parts.append(str(file))
            merged = Merger(Merging(drop_tables=[])).merge(parts)
            file = Path(folder) / f"{weight}.ttf"; merged.save(file); made = TTFont(file)
            made["OS/2"].usWeightClass = weight
            # Letters of 600 add up to whole pixels at 125 %, and Windows then finds its own box a hair too narrow and drops the last one.
            if family == "KY Mono": made["hmtx"].metrics = {name: (width - 1 if width else 0, left) for name, (width, left) in made["hmtx"].metrics.items()}
            rename(made, family, weight); whole.fonts.append(made)
        whole.save(here / target)
    print(target, len(whole.fonts), "weights,", (here / target).stat().st_size, "bytes")


collect("jetbrains-mono", "KY Mono", (400, 500, 600, 700, 800), ("latin", "latin-ext", "cyrillic", "cyrillic-ext", "greek", "vietnamese"), "KyMono.ttc")
collect("roboto", "KY Roboto", (400, 500, 600, 700), ("latin", "latin-ext", "cyrillic", "cyrillic-ext", "greek", "vietnamese"), "KyRoboto.ttc")
