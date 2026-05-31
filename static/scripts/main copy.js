import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DecalGeometry } from "three/addons/geometries/DecalGeometry.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";

// --- STATE & GLOBALS ---
let scene, camera, renderer, clothMesh, raycaster, orbit, transform;
let currentStickerTexture = null;
let selectedSticker = null;
let isErasing = false;
let eraserSize = 20;

const stickers = [];
const clothParts = [];
const stickerMetadata = new Map();
const cachedTextures = {}; 
const mouse = new THREE.Vector2();
const textureLoader = new THREE.TextureLoader();

// --- UNDO/REDO STACK ---
const MAX_HISTORY = 30;
let undoStack = [];
let redoStack = [];

// Track states for dragging/erasing
let transformInitialState = null;
let eraseInitialState = null;
let isActivelyErasing = false;
let objectBeingErased = null;

// DOM Cache
const DOM = {};

const FABRIC_TEXTURES = {
  cotton: { map: "/static/textures/cotton_map.png", bump: "/static/textures/cotton_bump.png", scale: 10.9 },
  silk: { map: "/static/textures/silk_map.jpg", bump: "/static/textures/silk_bump.jpg", scale: 4.5 },
  wool: { map: "/static/textures/wool_map.jpg", bump: "/static/textures/wool_bump.jpg", scale: 4.6 },
  linen: { map: "/static/textures/mix_map.jpg", bump: "/static/textures/mix_bump.jpg", scale: 5.6 },
};

init();

function init() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x111827);

  camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
  camera.position.set(0, 0, 3);

  renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  document.body.appendChild(renderer.domElement);

  scene.add(new THREE.AmbientLight(0xffffff, 0.8));
  const dirLight = new THREE.DirectionalLight(0xffffff, 1);
  dirLight.position.set(5, 5, 5);
  scene.add(dirLight);

  orbit = new OrbitControls(camera, renderer.domElement);
  transform = new TransformControls(camera, renderer.domElement);
  transform.setSpace("local");

  // Transform Controls Event
  transform.addEventListener("change", () => {
    if (selectedSticker && transform.dragging) {
      reprojectSticker(selectedSticker);
      updateNumericalInputs();
    }
  });

  transform.addEventListener("dragging-changed", (e) => {
    orbit.enabled = !e.value;
    if (!selectedSticker) return;
    
    if (e.value) {
      transformInitialState = {
        pos: selectedSticker.position.clone(),
        rot: selectedSticker.quaternion.clone(),
        scale: selectedSticker.scale.clone()
      };
    } else if (transformInitialState) {
      const finalState = {
        pos: selectedSticker.position.clone(),
        rot: selectedSticker.quaternion.clone(),
        scale: selectedSticker.scale.clone()
      };
      
      if (!transformInitialState.pos.equals(finalState.pos) || 
          !transformInitialState.rot.equals(finalState.rot) || 
          !transformInitialState.scale.equals(finalState.scale)) {
        
        executeAction({
          type: 'transform',
          mesh: selectedSticker,
          initial: transformInitialState,
          final: finalState,
          execute: function() { applyState(this.mesh, this.final); },
          undo: function() { applyState(this.mesh, this.initial); }
        });
      }
      transformInitialState = null;
    }
  });
  scene.add(transform);

  // Cache DOM
  DOM.posX = document.getElementById("posX");
  DOM.posY = document.getElementById("posY");
  DOM.scaleX = document.getElementById("scaleX");
  DOM.scaleY = document.getElementById("scaleY");
  DOM.rotZ = document.getElementById("rotZ");
  DOM.editPanel = document.getElementById("editPanel");
  DOM.stickerList = document.getElementById("stickerList");
  DOM.eraserBtn = document.getElementById("eraserBtn");
  DOM.fabricBtns = document.querySelectorAll(".fabric-btn");
  DOM.undoBtn = document.getElementById("undoBtn");
  DOM.redoBtn = document.getElementById("redoBtn");

  raycaster = new THREE.Raycaster();
  window.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("resize", onWindowResize);
  window.addEventListener("keydown", onKeyDown);

  document.getElementById("deleteBtn").onclick = () => { if(selectedSticker) removeStickerAction(selectedSticker); };
  document.getElementById("modelColor").oninput = (e) => updateModelColor(e.target.value);
  DOM.eraserBtn.onclick = toggleEraser;
  document.getElementById("eraserSize").oninput = (e) => { eraserSize = parseInt(e.target.value, 10); };
  document.getElementById("snapBtn").onclick = takeSnapshot;
  
  DOM.undoBtn.onclick = handleUndo;
  DOM.redoBtn.onclick = handleRedo;

  ["posX", "posY", "scaleX", "scaleY", "rotZ"].forEach((id) => {
    DOM[id].addEventListener("change", (e) => handleNumericalChange(e));
    DOM[id].addEventListener("input", applyNumericalValues);
  });

  setupFileInput();
  updateUndoRedoUI();

  const loader = new GLTFLoader();
  loader.load("/static/assets/models/thsirt_new.gltf", (gltf) => {
    clothMesh = gltf.scene;
    clothMesh.traverse((child) => {
      if (child.isMesh) {
        child.material = new THREE.MeshStandardMaterial({
          color: new THREE.Color(0xffffff),
          roughness: 1.0,
          metalness: 0.0,
          side: THREE.DoubleSide,
        });
        child.userData.isCloth = true;
        clothParts.push(child);
      }
    });
    scene.add(clothMesh);
    window.setFabric("cotton");
  });

  animate();
}

// --- UPDATED: ROBUST REPROJECTION ---
function reprojectSticker(mesh) {
  const data = stickerMetadata.get(mesh);
  if (!data || !clothMesh) return;

  let hitObject = data.targetMesh;

  // 1. Position Projection (Translate Mode)
  if (transform.getMode() === "translate") {
    // Raycast from camera THROUGH the sticker current position
    const dir = new THREE.Vector3().subVectors(mesh.position, camera.position).normalize();
    raycaster.set(camera.position, dir);
    
    const intersects = raycaster.intersectObject(clothMesh, true);
    
    if (intersects.length > 0) {
      const hit = intersects[0];
      hitObject = hit.object;
      
      // Update position to the hit point
      mesh.position.copy(hit.point);
      
      // Calculate orientation based on surface normal
      const newNormal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
      const currentForward = new THREE.Vector3(0, 0, 1).applyQuaternion(mesh.quaternion);
      const alignQuat = new THREE.Quaternion().setFromUnitVectors(currentForward, newNormal);
      
      mesh.quaternion.premultiply(alignQuat);
      
      // Save for "out of bounds" recovery
      data.lastValidPos.copy(mesh.position);
      data.lastValidRot.copy(mesh.quaternion);
      data.targetMesh = hit.object;
    } else {
      // Recovery: If ray misses, snap back to last valid surface point
      mesh.position.copy(data.lastValidPos);
      mesh.quaternion.copy(data.lastValidRot);
    }
  }

  // 2. Geometry Regeneration (For all modes: Translate, Rotate, Scale)
  mesh.geometry.dispose(); 
  
  // Apply visual scaling to the Decal Projection box
  const finalSize = new THREE.Vector3(
    data.initialBaseSize * mesh.scale.x,
    data.initialBaseSize * mesh.scale.y,
    data.initialBaseSize // Depth of projection
  );
  
  // Re-calculate the Decal Geometry
  // We use Euler from the mesh's quaternion to ensure it matches the gizmo's rotation
  const newGeom = new DecalGeometry(
    hitObject, 
    mesh.position, 
    new THREE.Euler().setFromQuaternion(mesh.quaternion), 
    finalSize
  );

  // DecalGeometry is generated in world space; we must move it to the mesh's local space
  mesh.updateMatrixWorld();
  const invMat = mesh.matrixWorld.clone().invert();
  newGeom.applyMatrix4(invMat);
  
  mesh.geometry = newGeom;
}

// --- UNDO / REDO ENGINE ---
function executeAction(action) {
  action.execute();
  undoStack.push(action);
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack = []; 
  updateUndoRedoUI();
}

function handleUndo() {
  if (undoStack.length === 0) return;
  const action = undoStack.pop();
  action.undo();
  redoStack.push(action);
  updateUndoRedoUI();
  refreshStickerList();
}

function handleRedo() {
  if (redoStack.length === 0) return;
  const action = redoStack.pop();
  action.execute();
  undoStack.push(action);
  updateUndoRedoUI();
  refreshStickerList();
}

function updateUndoRedoUI() {
  DOM.undoBtn.disabled = undoStack.length === 0;
  DOM.redoBtn.disabled = redoStack.length === 0;
}

function addStickerAction(intersection) {
  const mesh = createStickerMesh(intersection);
  executeAction({
    type: 'add',
    mesh: mesh,
    execute: function() {
      scene.add(this.mesh);
      if(!stickers.includes(this.mesh)) stickers.push(this.mesh);
      selectSticker(this.mesh);
    },
    undo: function() {
      scene.remove(this.mesh);
      stickers.splice(stickers.indexOf(this.mesh), 1);
      if(selectedSticker === this.mesh) deselect();
    }
  });
}

function removeStickerAction(mesh) {
  executeAction({
    type: 'remove',
    mesh: mesh,
    execute: function() {
      scene.remove(this.mesh);
      stickers.splice(stickers.indexOf(this.mesh), 1);
      if(selectedSticker === this.mesh) deselect();
    },
    undo: function() {
      scene.add(this.mesh);
      stickers.push(this.mesh);
      selectSticker(this.mesh);
    }
  });
}

// --- STICKER CORE ---
function createStickerMesh(intersection) {
  const position = intersection.point.clone();
  const baseSize = 0.4;
  
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const img = currentStickerTexture.image;
  canvas.width = img.width; canvas.height = img.height;
  ctx.drawImage(img, 0, 0);

  const canvasTexture = new THREE.CanvasTexture(canvas);
  canvasTexture.colorSpace = THREE.SRGBColorSpace;
  
  const n = intersection.face.normal.clone().transformDirection(intersection.object.matrixWorld);
  const dummy = new THREE.Object3D();
  dummy.position.copy(position);
  dummy.lookAt(position.clone().add(n));
  dummy.updateMatrix();

  const decalMat = new THREE.MeshPhongMaterial({
    map: canvasTexture,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
  });
  
  const decalGeom = new DecalGeometry(intersection.object, position, dummy.rotation, new THREE.Vector3(baseSize, baseSize, baseSize));
  decalGeom.applyMatrix4(dummy.matrix.clone().invert());

  const decalMesh = new THREE.Mesh(decalGeom, decalMat);
  decalMesh.position.copy(dummy.position);
  decalMesh.quaternion.copy(dummy.quaternion);

  stickerMetadata.set(decalMesh, {
    targetMesh: intersection.object,
    context: ctx,
    initialBaseSize: baseSize,
    lastValidPos: dummy.position.clone(),
    lastValidRot: dummy.quaternion.clone(),
  });
  
  return decalMesh;
}

// --- UI & TOOLS ---
window.changeLayer = function(dir) {
  if (!selectedSticker) return;
  const currentOffset = selectedSticker.material.polygonOffsetFactor || -4;
  const newOffset = currentOffset - dir; 

  executeAction({
    type: 'layer',
    mesh: selectedSticker,
    oldZ: currentOffset,
    newZ: newOffset,
    execute: function() { 
      this.mesh.material.polygonOffsetFactor = this.newZ;
      this.mesh.material.needsUpdate = true;
    },
    undo: function() { 
      this.mesh.material.polygonOffsetFactor = this.oldZ;
      this.mesh.material.needsUpdate = true;
    }
  });
}

window.setFabric = function (fabricName) {
  const config = FABRIC_TEXTURES[fabricName];
  if (!config || !clothMesh) return;
  DOM.fabricBtns.forEach((btn) => btn.classList.toggle("active", btn.innerText.toLowerCase() === fabricName));
  if (cachedTextures[fabricName]) {
    applyTexturesToCloth(cachedTextures[fabricName].map, cachedTextures[fabricName].bump);
    return;
  }
  const colorMap = textureLoader.load(config.map, (tex) => {
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(1 / config.scale, 1 / config.scale);
    tex.colorSpace = THREE.SRGBColorSpace;
  });
  const bumpMap = textureLoader.load(config.bump, (tex) => {
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(1 / config.scale, 1 / config.scale);
  });
  cachedTextures[fabricName] = { map: colorMap, bump: bumpMap };
  applyTexturesToCloth(colorMap, bumpMap);
};

function applyTexturesToCloth(colorMap, bumpMap) {
  clothParts.forEach((child) => {
    child.material.map = colorMap;
    child.material.bumpMap = bumpMap;
    child.material.bumpScale = 0.02;
    child.material.needsUpdate = true;
  });
}

function updateModelColor(hex) {
  const color = new THREE.Color(hex);
  clothParts.forEach((child) => child.material.color.copy(color));
}

// --- POINTER & ERASER ---
function onPointerDown(event) {
  if (event.target !== renderer.domElement || transform.axis !== null) return;
  updateMouseCoords(event);
  raycaster.setFromCamera(mouse, camera);
  const stickerIntersects = raycaster.intersectObjects(stickers, false);
  if (isErasing && stickerIntersects.length > 0) {
    const hit = stickerIntersects[0];
    const data = stickerMetadata.get(hit.object);
    if (data && data.context) {
      isActivelyErasing = true;
      objectBeingErased = hit.object;
      eraseInitialState = data.context.getImageData(0, 0, data.context.canvas.width, data.context.canvas.height);
      eraseAtUV(hit.uv, data, hit.object);
    }
    return;
  }
  if (isErasing) return;
  if (stickerIntersects.length > 0) {
    selectSticker(stickerIntersects[0].object);
    return;
  }
  const clothIntersects = raycaster.intersectObject(clothMesh, true);
  if (clothIntersects.length > 0) {
    if (selectedSticker) deselect();
    else if (currentStickerTexture) addStickerAction(clothIntersects[0]);
  } else {
    deselect();
  }
}

function onPointerMove(event) {
  if (!isErasing || !isActivelyErasing || event.buttons !== 1) return;
  updateMouseCoords(event);
  raycaster.setFromCamera(mouse, camera);
  const intersects = raycaster.intersectObject(objectBeingErased, false);
  if (intersects.length > 0) {
    const hit = intersects[0];
    const data = stickerMetadata.get(hit.object);
    if (data && data.context && hit.uv) eraseAtUV(hit.uv, data, hit.object);
  }
}

function onPointerUp(event) {
  if (isErasing && isActivelyErasing && objectBeingErased && eraseInitialState) {
     const data = stickerMetadata.get(objectBeingErased);
     const eraseFinalState = data.context.getImageData(0, 0, data.context.canvas.width, data.context.canvas.height);
     executeAction({
        type: 'erase', mesh: objectBeingErased, initial: eraseInitialState, final: eraseFinalState, data: data,
        execute: function() { this.data.context.putImageData(this.final, 0, 0); this.mesh.material.map.needsUpdate = true; },
        undo: function() { this.data.context.putImageData(this.initial, 0, 0); this.mesh.material.map.needsUpdate = true; }
     });
     isActivelyErasing = false; objectBeingErased = null; eraseInitialState = null;
  }
}

function eraseAtUV(uv, data, mesh) {
    const ctx = data.context;
    ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    ctx.arc(uv.x * ctx.canvas.width, (1 - uv.y) * ctx.canvas.height, eraserSize, 0, Math.PI * 2);
    ctx.fill();
    mesh.material.map.needsUpdate = true;
}

// --- UTILS ---
function applyState(mesh, state) {
  mesh.position.copy(state.pos);
  mesh.quaternion.copy(state.rot);
  mesh.scale.copy(state.scale);
  reprojectSticker(mesh);
  if(selectedSticker === mesh) updateNumericalInputs();
}

function applyNumericalValues() {
  if (!selectedSticker) return;
  selectedSticker.position.x = parseFloat(DOM.posX.value) || 0;
  selectedSticker.position.y = parseFloat(DOM.posY.value) || 0;
  selectedSticker.scale.x = parseFloat(DOM.scaleX.value) || 0.1;
  selectedSticker.scale.y = parseFloat(DOM.scaleY.value) || 0.1;
  selectedSticker.rotation.z = (parseFloat(DOM.rotZ.value) || 0) * (Math.PI / 180);
  reprojectSticker(selectedSticker);
}

function handleNumericalChange() {
  if (!selectedSticker) return;
  // This would ideally store numericalInitialState on "focus" to properly undo numerical edits.
}

function updateNumericalInputs() {
  if (!selectedSticker) return;
  DOM.posX.value = selectedSticker.position.x.toFixed(2);
  DOM.posY.value = selectedSticker.position.y.toFixed(2);
  DOM.scaleX.value = selectedSticker.scale.x.toFixed(2);
  DOM.scaleY.value = selectedSticker.scale.y.toFixed(2);
  DOM.rotZ.value = Math.round(selectedSticker.rotation.z * (180 / Math.PI));
}

function refreshStickerList() {
  if (!DOM.stickerList) return;
  DOM.stickerList.innerHTML = stickers.length === 0 ? '<div style="padding:10px; color:#4b5563; font-size:0.7rem">Empty Workspace</div>' : "";
  stickers.forEach((sticker, index) => {
    const item = document.createElement("div");
    item.className = `sticker-list-item ${selectedSticker === sticker ? "selected" : ""}`;
    item.innerHTML = `<span>Art Layer ${index + 1}</span>`;
    item.onclick = (e) => { e.stopPropagation(); selectSticker(sticker); };
    DOM.stickerList.appendChild(item);
  });
}

function updateMouseCoords(event) {
  mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
  mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
}

function onKeyDown(event) {
  if(event.ctrlKey || event.metaKey) {
     if(event.key.toLowerCase() === 'z') { event.preventDefault(); handleUndo(); return; }
     if(event.key.toLowerCase() === 'y') { event.preventDefault(); handleRedo(); return; }
  }
  if (!selectedSticker || isErasing) return;
  const key = event.key.toLowerCase();
  if (key === "w") transform.setMode("translate");
  if (key === "e") transform.setMode("scale");
  if (key === "r") transform.setMode("rotate");
}

function selectSticker(mesh) {
  if (isErasing) toggleEraser();
  selectedSticker = mesh;
  transform.attach(mesh);
  DOM.editPanel.style.display = "flex";
  updateNumericalInputs();
  refreshStickerList();
}

function deselect() {
  selectedSticker = null;
  transform.detach();
  DOM.editPanel.style.display = "none";
  refreshStickerList();
}

function toggleEraser() {
  isErasing = !isErasing;
  DOM.eraserBtn.classList.toggle("active", isErasing);
  DOM.eraserBtn.innerText = isErasing ? "Eraser: ON" : "Eraser: OFF";
  if (isErasing) deselect();
  orbit.enabled = !isErasing;
}

function takeSnapshot() {
  renderer.render(scene, camera);
  const canvas = renderer.domElement;
  const link = document.createElement("a");
  link.download = `design-${Date.now()}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
}

function setupFileInput() {
  document.getElementById("stickerInput").onchange = (e) => {
    const file = e.target.files[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (ev) => {
        textureLoader.load(ev.target.result, (tex) => { currentStickerTexture = tex; });
      };
      reader.readAsDataURL(file);
    }
  };
}

function animate() {
  requestAnimationFrame(animate);
  renderer.render(scene, camera);
}

function onWindowResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}