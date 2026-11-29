# panorama-walkthrough

A browser viewer for walking through the 360° panoramas of a building survey: drag to look around,
press <kbd>W</kbd> to walk to what you're looking at, switch floors, and share a link that opens the
exact same view.

I built the production version of this at work for laser-scanner and mobile-mapping surveys. This
repository is a clean rewrite of the core of it, made for my portfolio. It runs on a synthetic
building that I render myself (see [Demo data](#demo-data)), so nothing in it comes from a real
site.

![Walking through the synthetic office](docs/studio.png)

## Run it

```bash
npm install
npm start
```

That opens http://localhost:5180 on the demo office. Node 20+ is all you need.

| | |
|---|---|
| drag / arrow keys | look around |
| <kbd>W</kbd> / <kbd>↑</kbd> / click a ring on the floor | walk |
| double-click the floor | go to the station nearest that spot |
| <kbd>PgUp</kbd> / <kbd>PgDn</kbd> or the buttons top right | change floor |
| mouse wheel | zoom |
| hover the floor map | it grows; click a dot to jump there |

## What's in here

```
src/
  render/renderer.ts   WebGL2 renderer: one full-screen triangle, the shader does the rest
  render/camera.ts     yaw/pitch/fov camera, projection helpers
  render/textures.ts   progressive loading (preview -> full) and an LRU of GPU textures
  scene/site.ts        the site format: levels, floor plans, stations, line-of-sight graph
  nav/walk.ts          "walk to what I'm looking at" and double-click picking
  nav/link.ts          deep links (#/site/station?yaw=&pitch=&fov=)
  ui/floormap.ts       floor navigator with the view cone
  ui/overlay.ts        rings on the floor, projected as real circles
tools/
  synthscene.py        renders the demo building (panoramas, depth, point cloud, plans)
  build_site.py        survey folder -> static site (previews, depth maps, visibility graph)
public/sites/office/   the generated demo site
```

## Decisions worth explaining

**Raw WebGL2, not three.js.** A panorama viewer draws one textured sphere. With three.js you get a
scene graph, a sphere mesh and its UV seams, and a camera you then fight with. Here it's a single
full-screen triangle; the fragment shader builds each pixel's view ray and looks up longitude and
latitude directly. No mesh means no polygon artefacts at the poles, and the whole renderer is
short enough to read in one sitting.

**The seam.** Looking up an equirectangular image by longitude makes the screen-space derivative
jump by a full texture width where longitude wraps around, so the GPU picks the smallest mipmap
and draws a one-pixel line. The shader unwraps the derivatives before `textureGrad`, which fixes
it without turning mipmaps off.

**Moving between panoramas with real parallax.** A cross-fade looks cheap, and the usual trick
(pretend each panorama is a sphere a few metres across) wobbles badly next to door frames. Each
station ships a small depth map (8-bit, log encoded, ~15 KB). During a move the shader marches
each pixel's ray against both depth maps, finds where it passes behind the recorded surface and
samples each image there. Walls and door frames stay straight while you move. A static view
skips all of this and costs one texture lookup per pixel.

**Work that is done once, not in every browser.** Which stations can see each other is answered
offline by `build_site.py`, which casts a line between every pair against the geometry. The
viewer only reads a list. That list drives the floor rings, <kbd>W</kbd> and double-click, so you
can never walk through a wall.

**"Walk to what I'm looking at."** <kbd>W</kbd> scores the visible stations by how far off your view
direction they are *and* how far away they are. Picking only by angle sends you to the far end
of a corridor; picking only by distance turns you around. The scoring is tested in
`src/nav/walk.test.ts`.

**Static hosting.** A site is a folder of JSON and images. The viewer needs no server code, so it
can sit on any CDN, and a deployment that needs logins only has to guard the folder.

**Progressive loading.** A 512 px preview (≈15 KB) goes on screen straight away, and the full image
replaces it when it has decoded. Decoding uses `createImageBitmap`, off the main thread. The
stations you can walk to next get their previews prefetched, so a move never shows a black frame.

**Deep links.** The address bar always holds `#/site/station?yaw=..&pitch=..&fov=..`, so sharing
a view means copying the URL. It's updated with `replaceState`, so you don't fill the back
button with history entries.

## Demo data

`tools/synthscene.py` is a small numpy ray tracer that builds a two-storey office out of boxes
(walls with door and window openings, desks, cabinets, radiators, ceiling lights) and renders it
the way a survey would see it: equirectangular panoramas at every station, a depth map per
panorama, a coloured point cloud and a floor plan per level. To regenerate everything:

```bash
python3 -m venv .venv && .venv/bin/pip install numpy pillow
.venv/bin/python tools/synthscene.py /tmp/office --no-cloud
.venv/bin/python tools/build_site.py /tmp/office public/sites/office
```

A real survey goes through the same `build_site.py` as long as it provides equirectangular JPEGs,
a poses CSV (`ID, filename, pano_pos_x/y/z, pano_ori_w/x/y/z`) and the geometry to test line of
sight against (a mesh or a point cloud instead of the synthetic boxes).

## Tests

```bash
npm test          # navigation and deep-link tests (node:test, no extra dependencies)
npm run build     # type-check and production build
```

## What the production version has that this doesn't

Accounts and per-project access, importers for mobile-mapping bundles and laser-scanner stations
(E57), floor plans generated from point clouds, and a link from Revit plans that turns the viewer
to the panorama you click. Those depend on data and systems I can't publish, so they stay out.
The rendering, navigation, loading and linking here follow the same design.

## License

MIT
