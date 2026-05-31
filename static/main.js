import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// --- 1. Advanced Calibration & Mirror Suite ---
const CONFIG = {
    // Positioning
    vOffset: 0.2,          // Adjust vertical anchor (collar height)
    hOffset: 0.0,           
    zOffset: 0.18,          // Distance from skin to prevent clipping
    
    // Scaling Logic
    scaleMultiplier: 1.45,  
    widthScale: 0.35,       
    heightScale: 0.7,      
    depthScale: 2.8,        // Z-axis sensitivity
    
    // Logic Smoothing (EMA - Exponential Moving Average)
    lerpPos: 0.25,          // Speed of following movement
    lerpRot: 0.15,          // Speed of matching rotation
    lerpScale: 0.1,         // Speed of sizing changes
    
    // Mirror & FOV
    mirrorVideo: true,      // Keeps the "Mirror" look for the user
    fieldOfView: 45,        // Matches MediaPipe's internal camera projection
    modelRotationY: 0 // Flip model 180 deg if front faces away
    // modelRotationY: Math.PI // Flip model 180 deg if front faces away
};

let clothModel, bones = {}, wrapper;
const videoElement = document.getElementById('videoElement');
const outputCanvas = document.getElementById('outputCanvas');
const canvasCtx = outputCanvas.getContext('2d');

// --- 2. Three.js Engine Setup ---
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(CONFIG.fieldOfView, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.z = 3.5; // Slightly further back for better perspective coverage

const renderer = new THREE.WebGLRenderer({ 
    canvas: document.getElementById('threeCanvas'), 
    alpha: true, 
    antialias: true 
});
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;

// Advanced Lighting for Realism
scene.add(new THREE.AmbientLight(0xffffff, 2.2));
const spotLight = new THREE.SpotLight(0xffffff, 1.5);
spotLight.position.set(2, 5, 5);
scene.add(spotLight);

// --- 3. Model Logic & Pivot Management ---
const loader = new GLTFLoader();
loader.load('/static/assets/models/thsirt_new.gltf', (gltf) => {
    const rawModel = gltf.scene;
    
    // Precise Bounding Box centering
    const box = new THREE.Box3().setFromObject(rawModel);
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());

    // Pivot is set to the NECK center (Max Y)
    rawModel.position.set(-center.x, -box.max.y, -center.z);
    rawModel.rotation.y = CONFIG.modelRotationY;

    wrapper = new THREE.Group();
    wrapper.add(rawModel);
    scene.add(wrapper);
    clothModel = wrapper;

    // Map bones for arm movement
    rawModel.traverse(n => {
        if (n.isBone) {
            const b = n.name.toLowerCase();
            if (b.includes('spine')) bones.spine = n;
            if (b.includes('leftarm')) bones.lArm = n;
            if (b.includes('rightarm')) bones.rArm = n;
            if (b.includes('leftforearm')) bones.lForearm = n;
            if (b.includes('rightforearm')) bones.rForearm = n;
        }
    });
    startApp();
});

// --- 4. Mirror-Aware Coordinate Mapping ---
function get3D(landmark) {
    const aspect = window.innerWidth / window.innerHeight;
    
    // MIRROR MATH: Invert X to align with the mirrored canvasCtx drawing
    const x = (landmark.x - 0.5) * 2 * aspect; 
    const y = (0.5 - landmark.y) * 2;
    const z = -landmark.z * CONFIG.depthScale; 
    
    return new THREE.Vector3(x, y, z);
}

// --- 5. The Core AI Logic ---
function onPose(results) {
    canvasCtx.save();
    canvasCtx.clearRect(0, 0, outputCanvas.width, outputCanvas.height);
    
    /** * MIRROR SYNC: 
     * We flip the drawing context so the user sees a mirror image.
     */
    canvasCtx.scale(-1, 1);
    canvasCtx.translate(-outputCanvas.width, 0);
    canvasCtx.drawImage(results.image, 0, 0, outputCanvas.width, outputCanvas.height);
    
    if (results.poseLandmarks && clothModel) {
        // Draw skeletal landmarks for calibration feedback
        window.drawConnectors(canvasCtx, results.poseLandmarks, POSE_CONNECTIONS, {color: '#00FF00', lineWidth: 1});

        const lm = results.poseLandmarks;
        const j = {
            lS: get3D(lm[11]), rS: get3D(lm[12]),
            lE: get3D(lm[13]), rE: get3D(lm[14]),
            lW: get3D(lm[15]), rW: get3D(lm[16]),
            lH: get3D(lm[23]), rH: get3D(lm[24])
        };

        // 1. POSITIONING (Neck Anchor)
        const neck = new THREE.Vector3().lerpVectors(j.lS, j.rS, 0.5);
        const midHip = new THREE.Vector3().lerpVectors(j.lH, j.rH, 0.5);
        
        const targetPos = neck.clone().add(new THREE.Vector3(CONFIG.hOffset, CONFIG.vOffset, CONFIG.zOffset));
        clothModel.position.lerp(targetPos, CONFIG.lerpPos);

        // 2. ROTATION (Mirror-Corrected)
        /**
         * We find the normal vector of the chest. 
         * By using cross-product of shoulder and spine, we get a 
         * vector that always points "out" from your chest.
         */
        const shoulderVec = new THREE.Vector3().subVectors(j.lS, j.rS).normalize();
        const spineVec = new THREE.Vector3().subVectors(neck, midHip).normalize();
        const chestNormal = new THREE.Vector3().crossVectors(shoulderVec, spineVec).normalize();
        
        // Mirror compensation for the lookAt target
        const lookAtTarget = new THREE.Vector3().addVectors(clothModel.position, chestNormal);
        clothModel.lookAt(lookAtTarget);

        // 3. ADAPTIVE SCALING
        const bodyWidth = j.lS.distanceTo(j.rS);
        const bodyHeight = neck.distanceTo(midHip);
        
        const sX = (bodyWidth / CONFIG.widthScale) * CONFIG.scaleMultiplier;
        const sY = (bodyHeight / CONFIG.heightScale) * CONFIG.scaleMultiplier;
        const sZ = (sX + sY) / 2.2; // Avoid "flat" look by giving depth based on width
        
        clothModel.scale.lerp(new THREE.Vector3(sX, sY, sZ), CONFIG.lerpScale);

        // 4. BONE RIGGING (Inverse Kinematics Lite)
        const vL = new THREE.Vector3(1, 0, 0); 
        const vR = new THREE.Vector3(-1, 0, 0);

        const applyRot = (bone, start, end, base) => {
            if (!bone) return;
            const dir = new THREE.Vector3().subVectors(end, start).normalize();
            const q = new THREE.Quaternion().setFromUnitVectors(base, dir);
            bone.quaternion.slerp(q, 0.3); // High smoothing on arms for stability
        };

        applyRot(bones.lArm, j.lS, j.lE, vL);
        applyRot(bones.lForearm, j.lE, j.lW, vL);
        applyRot(bones.rArm, j.rS, j.rE, vR);
        applyRot(bones.rForearm, j.rE, j.rW, vR);
    }
    canvasCtx.restore();
}

// --- 6. Boot Logic ---
function startApp() {
    const pose = new Pose({locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/pose/${file}`});
    pose.setOptions({ modelComplexity: 1, smoothLandmarks: true, minDetectionConfidence: 0.7 });
    pose.onResults(onPose);

    const cam = new Camera(videoElement, {
        onFrame: async () => { await pose.send({image: videoElement}); },
        width: 1280, height: 720
    });
    cam.start();
}

function animate() {
    requestAnimationFrame(animate);
    renderer.render(scene, camera);
}
animate();

window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
});