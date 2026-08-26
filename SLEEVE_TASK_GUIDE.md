# Sleeve Movement — Step-by-Step Guide

*What was asked, what was found, what was changed, and how to run and verify it.*
*Date: 2026-08-04 · Target machine: Lenovo IdeaPad Slim 5 13ARP10 (Ryzen 7 7735HS, Radeon 680M iGPU, Windows 11)*

---

## 1. The task (from the WhatsApp voice note)

The audio (Hindi, 62 s) was transcribed with Whisper large-v3. Summary of the instructions:

1. Run the **tryon** project. The URL shown in the terminal is `IP-address:port`.
2. After the port, add a slash and open the **sleeves / sleeve-movement** route — the exact
   route name is in the `.py` file.
3. That page has controls to move the shirt model's sleeves up/down. Currently they move
   only a little — **make the sleeves able to go further up and further down**.
4. A "**deformation**" concept (Three.js + JS) is used there — **see how much more it can be
   optimized**, so that pressing up/down moves the sleeves **in a better way**.

Additional requirement from chat: everything must run smoothly on the Lenovo IdeaPad Slim 5
(integrated Radeon 680M graphics — no discrete GPU).

Decisions confirmed in chat before implementing:
- Movement style: **rigid shoulder-hinge rotation** (like a real arm lift).
- Keep **only the Up/Down sliders** (the Roll / Forward-Backward sliders were dead code — removed).
- **Runtime-only** fix for the duplicated model data (model files on disk left untouched).
- Only the `/sleeve-movement` page changed; the main try-on page (`/`) untouched.

---

## 2. Where everything is

| Thing | Location |
|---|---|
| Repo (cloned from `https://github.com/create-codezero/tryon.git`) | `D:\post\shirt(sleeves)\tryon` |
| Flask server + routes | `app.py` (routes `/` and `/sleeve-movement`, port **5002**) |
| Sleeve page markup | `templates/sleeve_movement.html` **(edited)** |
| Sleeve page logic | `static/sleeve_control.js` **(rewritten)** |
| 3D shirt model | `static/assets/models/thsirt_new.gltf` + `thsirt_new.bin` (unchanged) |
| This guide | `SLEEVE_TASK_GUIDE.md` |

## 3. How to run (on the laptop)

```bash
pip install flask
```

```bash
python app.py
```

Then open `http://<the-IP-shown>:5002/sleeve-movement` (on the same machine:
`http://127.0.0.1:5002/sleeve-movement`). The page needs internet once to fetch Three.js
from the CDN (importmap in the HTML).

---

## 4. What was wrong (diagnosis)

Measured on the original code before changing anything:

1. **The whole shirt exists twice in the model file.** `thsirt_new.gltf` contains two
   byte-identical nodes (`Sleeves_Node`, `Sleeves_Node.001`), each holding a sleeve mesh
   (38,628 verts) *and* a body mesh (206,600 verts). The page rendered ~490K vertices,
   twice, perfectly overlapping.
2. **The body was being deformed as a "sleeve".** The old code matched meshes by
   `name.includes('sleeve')` — but *every* mesh inherits the name "Sleeves", so all four
   meshes (including both 206K-vert bodies) went into the deformation loop.
3. **Geometry was exploded ~6×.** `toNonIndexed()` turned 38K indexed verts into 221K, and
   1.2M-index bodies into 1.2M verts. Total looped per slider tick: **~2.85 million vertices**.
4. **Everything ran on every slider `input` event** (dozens per second while dragging), each
   time followed by `computeVertexNormals()` + bounding box/sphere recomputation over all
   that geometry, plus `console.log` spam.
5. **4 of the 6 sliders did nothing** (Roll, Forward/Backward were never read by the JS).
6. **Movement range was tiny**: max slider = a fixed ~0.2-unit sideways push — a "smear",
   not a lift.

**Measured cost: ~138 ms per slider event** (on a desktop-class machine; far worse on the
laptop's iGPU) → ~7 fps while dragging.

---

## 5. What was changed

### `templates/sleeve_movement.html`
Removed the four dead sliders. Each sleeve keeps one **Up / Down** slider (−90°…+90°) plus
the Reset button. IDs (`leftPitch`, `rightPitch`, `resetBtn`) unchanged.

### `static/sleeve_control.js` (full rewrite)

**Deformation concept — shoulder-hinge rotation.**
Each sleeve now rotates rigidly around a hinge at the shoulder seam (a z-axis rotation
around a per-side pivot), the way a real arm lifts. A weight ramps smoothly from 0 at the
seam to 1 partway down the sleeve, so the fabric blends into the shoulder without tearing.
Slider = degrees of rotation, so ±90° swings the cuff from straight down to straight up —
the "go further up and further down" requirement.

**Optimizations, in the order they matter:**

| # | Change | Effect |
|---|---|---|
| 1 | Deduplicate meshes at load (keep first mesh per material, drop the rest **before first render**) | Halves draw calls, vertices, and VRAM; duplicate geometry never uploaded |
| 2 | Deform **only the sleeve primitive** (38,628 verts), never the body | 206K × 2 body verts excluded from the loop |
| 3 | Keep geometry **indexed** (no `toNonIndexed()`) | 38K verts instead of 221K |
| 4 | Precompute per-vertex side + weight **once at load**; store only affected verts (~14K per side) as `Uint32Array` + `Uint8Array` weight levels | Per-update loop touches only vertices that actually move |
| 5 | Quantize weights to 33 levels; per update build a 33-entry **cos/sin lookup table** | Trig runs 33×, not 38,000× — per vertex is 4 multiplies |
| 6 | Rotate the **stored original normals** with the same table | `computeVertexNormals()` (the single most expensive old call) eliminated entirely — a rotation transforms normals exactly |
| 7 | Skip bounding box/sphere recomputation; `frustumCulled = false` on the sleeve mesh | No per-update bounds work (model always on screen anyway) |
| 8 | Sliders only set a **target**; a rAF loop eases the mesh toward it (exponential smoothing, ~10/s rate) at most once per frame | Dragging can never outrun the frame rate; motion is smooth instead of snapping |
| 9 | **Render-on-demand**: the GPU redraws only when something changed | Idle page = 0 GPU load → cool, quiet laptop, battery saved |
| 10 | `pixelRatio` capped at **1.5**, `powerPreference: 'high-performance'` | Up to ~44% fewer pixels than DPR 2 — per-pixel cost is what iGPUs feel most |
| 11 | Sleeve material set to `DoubleSide` | Lifted sleeves show fabric underside correctly (cheaper than the old accidental "solution" of rendering the entire shirt twice) |
| 12 | No `console.log` in the hot path | Console I/O out of the update loop |
| 13 | Importmap switched to `three.module.min.js` (in the HTML) | Roughly half the download and JS parse time on first load |

> Recommended follow-up (needs a one-time download, so not done automatically): copy
> `three.module.min.js` and `GLTFLoader.js` into `static/vendor/` and point the importmap
> there — then the page works fully offline and never depends on the unpkg CDN.

A `window.__sleeveDebug` hook (scene, renderer, camera, current/target angles,
`applyDeformation()`) is exposed for inspection from the browser console.

---

## 6. Results (measured)

| Metric | Before | After |
|---|---|---|
| Vertices looped per update | ~2,855,000 (incl. both bodies, non-indexed) | ~28,700 (affected sleeve verts only) |
| Meshes drawn | 4 (whole shirt ×2) | 2 |
| Normals | Full `computeVertexNormals()` every event | Rotated analytically in the same loop |
| Cost per update | **137.6 ms** | **0.19 ms** (~**720× faster**) |
| Update trigger | Every `input` event | Max once per frame, only while moving |
| GPU when idle | Full render loop forever | 0 (render-on-demand) |
| Sleeve range | ~0.2-unit sideways push | Full ±90° arc around the shoulder |
| Working controls | 2 of 6 sliders | 2 of 2 sliders |

Verified in the running app: correct up/down directions per side, asymmetric poses work
(left up + right down), no seam tearing, no console errors, reset returns to exact rest pose.

## 7. Why this fits the IdeaPad Slim 5 specifically

- The Radeon 680M shares system RAM: halving vertex/VRAM traffic (dedupe) and capping
  resolution are the two biggest wins available on that GPU.
- The Ryzen 7735HS is strong, but 2.85M-vertex JS loops with normal recomputation would
  still stutter badly; the 0.19 ms update leaves the entire frame budget free.
- Render-on-demand keeps the fanless-quiet 13" chassis cool and preserves battery — the
  page draws nothing while nobody touches a slider.
- No new dependencies, no build step: still plain Flask + CDN Three.js.

## 8. How to verify yourself

1. Run the app (section 3) and open `/sleeve-movement`.
2. Drag **Up/Down** for each sleeve — the sleeve should swing smoothly around the shoulder,
   all the way up (+90) and all the way down (−90), with the underside shaded correctly.
3. Open DevTools → Console: no errors, no log spam while dragging.
4. Optional, in the console:
   ```js
   const d = window.__sleeveDebug;
   let t0 = performance.now();
   for (let i = 0; i < 100; i++) d.applyDeformation();
   (performance.now() - t0) / 100   // → ~0.2 ms per full update
   ```
5. Performance tab: with sliders untouched, the page should record no GPU/raster work.
