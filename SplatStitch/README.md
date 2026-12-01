# SplatStitch

Desktop app for joining several Gaussian-splat scans into one PLY:
**load several PLYs → line them up → export one stitched PLY.**

## Start it

- **Mac:** double-click `Start SplatStitch.command`
- **Windows:** double-click `Start SplatStitch.bat`

The first launch installs what it needs (takes a minute; needs Node.js from nodejs.org).

## Moving around

Same as the sample app: you walk through the scene in first person at eye height.
**W A S D** or arrow keys walk, **Q / E** go down / up, **Shift** sprints, **drag** to look,
**scroll** steps forward / back, **double-click** turns you toward a spot. **R** / *Start point*
returns to the start (taken from the reference scan's `nav.txt` when there is one),
**F** / *Overview* steps back to see every scan. Walk speed is in the top-right menu.

## How to stitch

1. **Add PLY files…** (or drag `.ply` files onto the window). Each new scan is placed **next to**
   the ones already loaded, floors lined up — not piled on top at the origin. The first scan in
   the list is the **reference**; use ↑ on a scan to make it the reference.
2. Select a scan and put it where it belongs:
   - **Size** slider / *Bigger*, *Smaller* — resizes around the scan's own middle.
   - The arrow pad moves it (relative to where you are looking), *Turn* rotates it around its
     middle. Click to step, hold to repeat; *Step* sets fine / normal / big.
   - Keys: **I J K L** move, **U / O** down / up, **[ ]** turn, **− / =** size (Shift = bigger steps).
   - **Alt/⌥-drag** in the view drags it, **Alt/⌥+Shift-drag** turns it.
   - *Place next to the others* / *Bring in front of me* for quick placement.
3. Optional precise alignment: **Pick matching points** (click a spot on the selected scan, then
   the same spot on the other; 3+ pairs) → *Align from points*, then **Fine-tune alignment**
   to snap it onto the overlapping surfaces.
4. **Export stitched PLY…** writes one file. Optionally remove duplicate splats where scans
   overlap (scans higher in the list win).

### Cleaning a scan (like SuperSplat)

Select the scan, then in **Clean up** pick **Box** (B), **Lasso** or **Brush** (P) and drag over
what you don't want — floaters, sky, the neighbour's room. The selection goes through everything
behind it, like SuperSplat, and shows in yellow. **Shift** adds to the selection, **⌘/Ctrl**
removes from it; *Invert* is handy to keep only a part (select the part to keep → Invert →
Delete). **Delete** (or the Del key) removes the splats from the view and from the export —
your original PLY file is never changed. *Undo delete* / *Restore all* bring them back.
While a tool is on, the left mouse button selects and the right button looks around; Esc
turns the tool off.

### Keep only a marked area

**Keep area** (K) in Clean up: click the outer corners of the part you want — left corner,
right corner and so on, 3 or more (the same point marking as the Windows app's damage area).
The corners join into an orange outline. Press **Cut** (or Enter, or click the first corner
again) and everything outside that outline is removed — at every height, so marking a room's
floor corners keeps the whole room up to the ceiling. *Extra margin* keeps a little beyond the
outline so walls on the boundary survive. Backspace removes the last corner; *Undo delete*
brings the cut-away part back.

*Save alignment…* stores the placements (and clean-up) so you can come back later; the last session can also
be restored from the start screen. Hidden scans (◉/○) are left out of the export.
**Flip view** turns the view over if a scan shows upside down (view only).

## What the export does

Every splat gets its scan's move/turn/size applied: positions, normals, splat orientation,
splat size (for scale changes) and the view-dependent colour (spherical harmonics, rotated
properly). Scans with different SH degrees are merged at the highest degree. Input must be
standard binary PLY (not SuperSplat's *compressed* PLY — re-export those uncompressed).

## Try it without data

Click **Try it with two demo scans**: two overlapping captures of one room, the second one
knocked out of place.

## For developers

`npm install`, `npm start`. `node src/server.js` runs the UI in a normal browser (no file
dialogs). Code: `src/lib/` (PLY I/O, maths, ICP, export), `src/server.js` (local API),
`src/renderer/` (UI), `src/viewer/fpsWalkCamera.js` (the Mac-style walk camera),
`src/lib/navParser.js` (`nav.txt`). `src/lib/plyBinary.js` and `scripts/` are from the earlier
split/join prototype and are no longer used.
