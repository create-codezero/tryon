import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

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
    antialias: true
});

renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(window.devicePixelRatio);
renderer.outputColorSpace = THREE.SRGBColorSpace;

/* =========================================================
   LIGHTS
========================================================= */

scene.add(new THREE.AmbientLight(0xffffff, 2));

const light = new THREE.DirectionalLight(0xffffff, 2);
light.position.set(5, 10, 5);

scene.add(light);

/* =========================================================
   GLOBALS
========================================================= */

let shirtMeshes = [];

/* =========================================================
   LOAD MODEL
========================================================= */

const loader = new GLTFLoader();

loader.load(
    '/static/assets/models/thsirt_new.gltf',

    (gltf) => {

        const model = gltf.scene;

        // CENTER MODEL
        const box = new THREE.Box3().setFromObject(model);
        const center = box.getCenter(new THREE.Vector3());

        model.position.sub(center);

        scene.add(model);

        // STORE ALL SLEEVE MESHES
        model.traverse((obj) => {

            if (obj.isMesh) {

                console.log("MESH:", obj.name);

                if (
                    obj.name.toLowerCase().includes('sleeve')
                ) {

                    shirtMeshes.push(obj);

                    // --------------------------------
                    // CLONE GEOMETRY
                    // --------------------------------

                    obj.geometry = obj.geometry.clone();

                    // --------------------------------
                    // FORCE NON INDEXED
                    // --------------------------------

                    if (obj.geometry.index) {
                        obj.geometry =
                            obj.geometry.toNonIndexed();
                    }

                    // --------------------------------
                    // DYNAMIC USAGE
                    // --------------------------------

                    obj.geometry.attributes.position.setUsage(
                        THREE.DynamicDrawUsage
                    );

                    // --------------------------------
                    // SAVE ORIGINAL POSITIONS
                    // --------------------------------

                    obj.userData.originalPositions =
                        new Float32Array(
                            obj.geometry.attributes.position.array
                        );

                    console.log(
                        "SLEEVE REGISTERED:",
                        obj.name
                    );
                }
            }
        });

        setupControls();
    },

    undefined,

    (err) => {
        console.error(err);
    }
);

/* =========================================================
   CONTROLS
========================================================= */

function setupControls() {

    const sliders = {

        leftPitch: document.getElementById('leftPitch'),
        rightPitch: document.getElementById('rightPitch'),

        leftRoll: document.getElementById('leftRoll'),
        rightRoll: document.getElementById('rightRoll'),

        leftYaw: document.getElementById('leftYaw'),
        rightYaw: document.getElementById('rightYaw')
    };

    function updateSleeves() {

        const leftAmount =
            Number(sliders.leftPitch.value) * 0.01;

        const rightAmount =
            Number(sliders.rightPitch.value) * 0.01;

        shirtMeshes.forEach((mesh) => {

            const geometry = mesh.geometry;

            const position =
                geometry.attributes.position;

            const original =
                mesh.userData.originalPositions;

            // =========================================
            // DEFORMATION LOOP
            // =========================================

            for (let i = 0; i < position.count; i++) {

    const ix = i * 3;

    const x = original[ix];
    const y = original[ix + 1];
    const z = original[ix + 2];

    // RESET FIRST
    position.array[ix] = x;
    position.array[ix + 1] = y;
    position.array[ix + 2] = z;

    // =========================================
    // LEFT SLEEVE
    // =========================================

    if (x < -0.18 && y > 0.05) {

        // distance from shoulder
        const dist = Math.abs(x);

        // smooth falloff
        const influence =
            THREE.MathUtils.smoothstep(
                dist,
                0.18,
                0.55
            );

        // bend
        position.array[ix + 2] +=
            leftAmount * influence * 0.25;

        // lift
        position.array[ix + 1] +=
            leftAmount *
            influence *
            0.12;
    }

    // =========================================
    // RIGHT SLEEVE
    // =========================================

    else if (x > 0.18 && y > 0.05) {

        const dist = Math.abs(x);

        const influence =
            THREE.MathUtils.smoothstep(
                dist,
                0.18,
                0.55
            );

        position.array[ix + 2] -=
            rightAmount * influence * 0.25;

        position.array[ix + 1] +=
            rightAmount *
            influence *
            0.12;
    }
}

            // =========================================
            // FORCE UPDATE
            // =========================================

            position.needsUpdate = true;

            geometry.computeVertexNormals();

            geometry.computeBoundingSphere();

            geometry.computeBoundingBox();
        });

        console.log(
            "UPDATED:",
            leftAmount,
            rightAmount
        );
    }

    // =============================================
    // SLIDER EVENTS
    // =============================================

    Object.values(sliders).forEach((slider) => {

        slider.addEventListener(
            'input',
            updateSleeves
        );
    });

    // =============================================
    // RESET BUTTON
    // =============================================

    document.getElementById('resetBtn')
        .addEventListener('click', () => {

            Object.values(sliders).forEach((s) => {
                s.value = 0;
            });

            updateSleeves();
        });

    updateSleeves();
}

/* =========================================================
   ANIMATION
========================================================= */

function animate() {

    requestAnimationFrame(animate);

    renderer.render(scene, camera);
}

animate();

/* =========================================================
   RESIZE
========================================================= */

window.addEventListener('resize', () => {

    camera.aspect =
        window.innerWidth / window.innerHeight;

    camera.updateProjectionMatrix();

    renderer.setSize(
        window.innerWidth,
        window.innerHeight
    );
});