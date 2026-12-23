"""Builds ../KyIcons.ttf: Lucide's drawings (the GPUI app's icon set, ISC license) under the Segoe codes this app asks for.

python build.py <lucide-static package folder>      a code missing here falls back to Segoe, so nothing ever goes blank
"""
import json, sys
from pathlib import Path
from fontTools.ttLib import TTFont
from fontTools.ttLib.tables._g_l_y_f import Glyph
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.subset import Subsetter, Options

CODES = """
E80F house|E8F1 library|E774 compass|EC05 radio|EB51 heart|EB52 heart*|E721 search|E713 settings|E9D9 activity|E896 download|E753 server
F140 list-x|F141 list-start|F142 list-end|E8FD list-music|E90B list-music|E8BD mic|E7F5 cable|E767 volume-2|E995 volume-2|E994 volume-1|E993 volume-1|E992 volume|E74F volume-x
E712 ellipsis|E740 maximize-2|E73F minimize-2|E944 minimize-2|E768 play|F5B0 play|E769 pause|E892 skip-back|E893 skip-forward|E8B1 shuffle|E8EE repeat|E8ED repeat-1
E76B chevron-left|E76C chevron-right|E70D chevron-down|E70E chevron-up|E711 x|E894 x|E73E check|E710 plus|E738 minus|E74D trash|E70F pencil|E8AC pencil
E8D6 music|EC4F music|E93C disc-3|E77B mic-vocal|E8EC tag|E81C history|E823 clock|E708 moon|E706 sun|E916 timer|E8CB arrow-up-down|E72C refresh-cw|E895 refresh-cw|E777 refresh-cw
E72B arrow-left|E72A arrow-right|E74A arrow-up|E71B link|E72D share-2|E8C8 copy|E8E1 thumbs-up|E8E0 thumbs-down|E734 star|E735 star*|E946 info|E783 circle-x|E7BA triangle-alert|E897 circle-question-mark
E93E radio|E9E9 sliders-horizontal|E9F5 audio-lines|E9D2 audio-lines|EC4A gauge|E945 zap|E7F6 headphones|E7F4 monitor|EC15 cast|E702 bluetooth|E701 wifi|E968 network|F384 wifi-off|E8CD cloud-off|E871 cloud-off|E703 plug-zap
E8B7 folder|E838 folder-open|E8F4 bookmark-plus|E8DE folder-input|E8E5 file-up|E898 upload|E958 disc|EDA2 hard-drive|E7C3 app-window|E7E7 bell|E8F2 message-circle|E902 users|E8FA user-plus|E8F8 user-minus|E748 circle-user-round|F3B1 log-out|E8AB arrow-left-right
E790 palette|E771 paintbrush|E7E8 power|E765 keyboard|E8D2 type|E8C1 languages|E8B8 sparkles|E8B9 image|E91B image|E81E panel-bottom|E8A3 zoom-in|E72E lock|E720 mic|E718 pin|E77A pin-off|E7A7 undo-2|E7BE sparkles|EA86 puzzle|EBE8 bug|F0E2 layout-grid|ED3C rotate-cw|ED3B rotate-ccw
"""

def outer(font, name):
    """The glyph's outline without its hole: the filled heart and star."""
    source, pen = font.getGlyphSet()[name], TTGlyphPen(None)
    from fontTools.pens.recordingPen import DecomposingRecordingPen
    record = DecomposingRecordingPen(font.getGlyphSet()); source.draw(record)
    parts, part = [], []
    for step in record.value:
        part.append(step)
        if step[0] in ("closePath", "endPath"): parts.append(part); part = []
    def area(steps):
        points = [p for op, args in steps for p in args if p]
        return (max(p[0] for p in points) - min(p[0] for p in points)) * (max(p[1] for p in points) - min(p[1] for p in points))
    for op, args in max(parts, key=area): getattr(pen, op)(*args)
    return pen.glyph()

root = Path(sys.argv[1]); font = TTFont(root / "font" / "lucide.ttf"); [font.reader.tables.pop(tag, None) for tag in ("GSUB", "GPOS", "GDEF")]; points = json.loads((root / "font" / "codepoints.json").read_text())
cmap = font.getBestCmap(); wanted, order = {}, list(font.getGlyphOrder()); glyf, hmtx = font["glyf"], font["hmtx"]
for entry in CODES.replace("\n", "|").split("|"):
    if not entry.strip(): continue
    code, name = entry.split(); filled = name.endswith("*"); name = name.rstrip("*")
    if name not in points: sys.exit(f"Lucide has no '{name}'")
    glyph = cmap[points[name]]
    if filled:
        solid = f"{glyph}.solid"
        if solid not in glyf.glyphs: glyf[solid] = outer(font, glyph); hmtx[solid] = hmtx[glyph]
        glyph = solid
    wanted[int(code, 16)] = glyph
for table in font["cmap"].tables:
    if table.isUnicode(): table.cmap = dict(wanted)
options = Options(); options.layout_features = []; options.name_IDs = ["*"]; options.notdef_outline = True
subset = Subsetter(options); subset.populate(unicodes=list(wanted)); subset.subset(font)
# Lucide's metrics leave the bearing at 0; the text engine moves a drawing by what the table and its outline differ in.
glyf, hmtx = font["glyf"], font["hmtx"]
for name in font.getGlyphOrder():
    if glyf[name].numberOfContours: glyf[name].recalcBounds(glyf); hmtx[name] = (hmtx[name][0], glyf[name].xMin)
# The same line box as Segoe's icon fonts, so an icon sits where the app centred the old one.
em = font["head"].unitsPerEm
for key, value in {"ascent": em, "descent": 0, "lineGap": 0}.items(): setattr(font["hhea"], key, value)
os2 = font["OS/2"]; os2.sTypoAscender, os2.sTypoDescender, os2.sTypoLineGap, os2.usWinAscent, os2.usWinDescent = em, 0, 0, em, 0
for record in font["name"].names:
    if record.nameID in (1, 4, 16): record.string = "KY Icons"
    if record.nameID == 6: record.string = "KYIcons"
target = Path(__file__).parent.parent / "KyIcons.ttf"; font.save(target); print(len(wanted), "icons,", target.stat().st_size, "bytes")
