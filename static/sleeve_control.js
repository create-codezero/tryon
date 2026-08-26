import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/* =========================================================
   TUNABLES
========================================================= */

// Rendering resolution cap. Integrated GPUs (e.g. Radeon 680M) pay
// per-pixel: full devicePixelRatio (often 2) means 4x the pixels of 1.
const MAX_PIXEL_RATIO = 1.5;

// Deformation weight ramp: 0 at the shoulder seam -> 1 partway down
// the sleeve. Expressed as a fraction of the sleeve's length so it
// adapts to the model instead of hardcoding coordinates.
const BLEND_FRACTION = 0.45;

// Weight quantization. Vertex weights are snapped to N+1 levels so the
// per-update trig (sin/cos) runs once per level, not once per vertex.
const WEIGHT_LEVELS = 32;

// Slider smoothing rate (per second). Higher = snappier, lower = floatier.
const SMOOTH_RATE = 10;

/* =========================================================
   THREE SCENE
========================================================= */

const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(
    45,
    window.innerWidth / window.innerHeight,
    0.1,
    100
);

camera.position.set(0, 0, 3);

const renderer = new THREE.WebGLRenderer({
    canvas: document.getElementById('threeCanvas'),
    alpha: true,
    antialias: true,
    powerPreference: 'high-performance'
});

renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
renderer.outputColorSpace = THREE.SRGBColorSpace;

/* =========================================================
   LIGHTS
========================================================= */

scene.add(new THREE.AmbientLight(0xffffff, 2));

const light = new THREE.DirectionalLight(0xffffff, 2);
light.position.set(5, 10, 5);
scene.add(light);

/* =========================================================
   STATE
========================================================= */

// One deformable sleeve mesh; per-side vertex sets built at load time.
let sleeve = null;

// Slider targets and smoothed current angles, radians. Positive = up.
const target = { left: 0, right: 0 };
const current = { left: 0, right: 0 };

// Render-on-demand: the GPU only redraws when something changed.
let needsRender = true;

/* =========================================================
   LOAD MODEL
========================================================= */

const loader = new GLTFLoader();

loader.load(
    '/static/assets/models/thsirt_new.gltf',

    (gltf) => {
        const model = gltf.scene;

        // The asset contains two byte-identical copies of the whole
        // shirt stacked on top of each other. Keep the first mesh per
        // material and drop the rest before anything is uploaded to
        // the GPU — halves both draw cost and VRAM.
        const keptByMaterial = new Map();
        const extras = [];

        model.traverse((obj) => {
            if (!obj.isMesh) return;
            const mat = obj.material.name;
            if (keptByMaterial.has(mat)) {
                extras.push(obj);
            } else {
                keptByMaterial.set(mat, obj);
            }
        });

        extras.forEach((obj) => obj.removeFromParent());

        const sleeveMesh = [...keptByMaterial.entries()]
            .find(([name]) => name.toLowerCase().includes('sleeve'))?.[1];
        const bodyMesh = [...keptByMaterial.entries()]
            .find(([name]) => name.toLowerCase().includes('body'))?.[1];

        if (!sleeveMesh) {
            console.error('No sleeve mesh found in model');
            return;
        }

        // Lifted sleeves expose their underside; the material is
        // single-sided in the file.
        sleeveMesh.material.side = THREE.DoubleSide;

        // CENTER MODEL
        const box = new THREE.Box3().setFromObject(model);
        model.position.sub(box.getCenter(new THREE.Vector3()));
        scene.add(model);

        prepareSleeve(sleeveMesh, bodyMesh);
        setupControls();
        needsRender = true;
    },

    undefined,

    (err) => console.error(err)
);

/* =========================================================
   DEFORMATION PRECOMPUTE

   The sleeve bends like a hinge at the shoulder seam: each vertex
   rotates around a per-side pivot on the Z axis, scaled by a weight
   that ramps from 0 (seam) to 1 (rigid outer sleeve). Everything
   that can be computed once — which vertices move, their weight
   level, the pivots — is computed here, so per-update work is just
   one 2D rotation per affected vertex from a small cos/sin table.

   Geometry stays INDEXED (38k verts). The old code's toNonIndexed()
   expanded it to 221k verts and also swept the 206k-vert body mesh
   into the loop — ~2.85M vertices per slider tick.
========================================================= */

function prepareSleeve(mesh, bodyMesh) {
    const geometry = mesh.geometry;
    const pos = geometry.attributes.position;
    const nrm = geometry.attributes.normal;

    pos.setUsage(THREE.DynamicDrawUsage);
    nrm.setUsage(THREE.DynamicDrawUsage);

    // The hinge sits just outside the body so seam vertices shared
    // with the torso stay put and the fabric never tears.
    geometry.computeBoundingBox();
    let hingeX = 0.21;
    if (bodyMesh) {
        bodyMesh.geometry.computeBoundingBox();
        hingeX = bodyMesh.geometry.boundingBox.max.x + 0.005;
    }
    const outerX = Math.max(
        Math.abs(geometry.boundingBox.min.x),
        geometry.boundingBox.max.x
    );
    const blendEndX = hingeX + BLEND_FRACTION * (outerX - hingeX);

    const count = pos.count;
    const arr = pos.array;

    // Pass 1: classify vertices, quantize weights, accumulate pivot.
    const sides = {
        left: { idx: [], level: [], pivotY: 0, pivotZ: 0, n: 0 },
        right: { idx: [], level: [], pivotY: 0, pivotZ: 0, n: 0 }
    };

    for (let i = 0; i < count; i++) {
        const x = arr[i * 3];
        const ax = Math.abs(x);
        if (ax <= hingeX) continue;

        const w = THREE.MathUtils.smoothstep(ax, hingeX, blendEndX);
        const side = x < 0 ? sides.left : sides.right;

        side.idx.push(i);
        side.level.push(Math.round(w * WEIGHT_LEVELS));

        // Pivot height/depth: average of the near-seam band.
        if (ax < hingeX + 0.25 * (blendEndX - hingeX)) {
            side.pivotY += arr[i * 3 + 1];
            side.pivotZ += arr[i * 3 + 2];
            side.n++;
        }
    }

    for (const side of [sides.left, sides.right]) {
        side.pivotY = side.n ? side.pivotY / side.n : 0;
        side.pivotZ = side.n ? side.pivotZ / side.n : 0;
        side.idx = new Uint32Array(side.idx);
        side.level = new Uint8Array(side.level);
    }

    sleeve = {
        mesh,
        left: { ...sides.left, pivotX: -hingeX, sign: -1 },
        right: { ...sides.right, pivotX: hingeX, sign: 1 },
        originalPositions: new Float32Array(arr),
        originalNormals: new Float32Array(nrm.array),
        // cos/sin per weight level, rebuilt each update (tiny).
        cosTable: new Float32Array(WEIGHT_LEVELS + 1),
        sinTable: new Float32Array(WEIGHT_LEVELS + 1)
    };

    // Deformation moves vertices in a known, bounded envelope; skip
    // per-update bounds recomputation and let the mesh always draw.
    mesh.frustumCulled = false;
}

/* =========================================================
   DEFORMATION UPDATE
========================================================= */

function deformSide(side, angle) {
    const { idx, level, pivotX, pivotY, sign } = side;
    const { cosTable, sinTable, originalPositions, originalNormals } = sleeve;

    const posArr = sleeve.mesh.geometry.attributes.position.array;
    const nrmArr = sleeve.mesh.geometry.attributes.normal.array;

    // Mirrored so positive angle lifts both sleeves up.
    const signed = sign * angle;

    for (let k = 0; k <= WEIGHT_LEVELS; k++) {
        const a = signed * (k / WEIGHT_LEVELS);
        cosTable[k] = Math.cos(a);
        sinTable[k] = Math.sin(a);
    }

    for (let j = 0; j < idx.length; j++) {
        const i3 = idx[j] * 3;
        const c = cosTable[level[j]];
        const s = sinTable[level[j]];

        // Rotate position around the hinge pivot (Z axis -> x,y only).
        const dx = originalPositions[i3] - pivotX;
        const dy = originalPositions[i3 + 1] - pivotY;
        posArr[i3] = pivotX + dx * c - dy * s;
        posArr[i3 + 1] = pivotY + dx * s + dy * c;
        posArr[i3 + 2] = originalPositions[i3 + 2];

        // Pure rotation: normals rotate the same way — no
        // computeVertexNormals() needed.
        const nx = originalNormals[i3];
        const ny = originalNormals[i3 + 1];
        nrmArr[i3] = nx * c - ny * s;
        nrmArr[i3 + 1] = nx * s + ny * c;
        nrmArr[i3 + 2] = originalNormals[i3 + 2];
    }
}

function applyDeformation() {
    deformSide(sleeve.left, current.left);
    deformSide(sleeve.right, current.right);

    const geometry = sleeve.mesh.geometry;
    geometry.attributes.position.needsUpdate = true;
    geometry.attributes.normal.needsUpdate = true;
    needsRender = true;
}

/* =========================================================
   CONTROLS
========================================================= */

function setupControls() {
    const leftSlider = document.getElementById('leftPitch');
    const rightSlider = document.getElementById('rightPitch');

    // Sliders only set targets; the animation loop eases the mesh
    // toward them at most once per frame, so dragging stays smooth
    // no matter how fast input events fire.
    const read = () => {
        target.left = THREE.MathUtils.degToRad(Number(leftSlider.value));
        target.right = THREE.MathUtils.degToRad(Number(rightSlider.value));
    };

    leftSlider.addEventListener('input', read);
    rightSlider.addEventListener('input', read);

    document.getElementById('resetBtn').addEventListener('click', () => {
        leftSlider.value = 0;
        rightSlider.value = 0;
        read();
    });

    read();
}

/* =========================================================
   ANIMATION — render only when something changed
========================================================= */

let lastTime = performance.now();

function animate(now) {
    requestAnimationFrame(animate);

    const dt = Math.min((now - lastTime) / 1000, 0.1);
    lastTime = now;

    if (sleeve) {
        const ease = 1 - Math.exp(-SMOOTH_RATE * dt);
        let moving = false;

        for (const key of ['left', 'right']) {
            const diff = target[key] - current[key];
            if (Math.abs(diff) > 1e-4) {
                current[key] += diff * ease;
                moving = true;
            } else if (current[key] !== target[key]) {
                current[key] = target[key];
                moving = true;
            }
        }

        if (moving) applyDeformation();
    }

    if (needsRender) {
        renderer.render(scene, camera);
        needsRender = false;
    }
}

requestAnimationFrame(animate);

/* =========================================================
   DEBUG HOOK — inspect scene/perf from the browser console
========================================================= */

window.__sleeveDebug = {
    scene,
    renderer,
    camera,
    get sleeve() { return sleeve; },
    target,
    current,
    applyDeformation: () => sleeve && applyDeformation()
};

/* =========================================================
   RESIZE
========================================================= */

window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
    needsRender = true;
});
