<template>
  <section ref="container" class="campus-scene" data-testid="campus-scene" :data-ready="loaded" :data-mode="sceneMode" :data-registered="registered" :data-model-loaded="loaded" :data-marker-count="labels.length" :data-trail-points="trailPointCount" :data-projection-scale="stereoFrame?.scale" :data-range-rays="0" :data-target-visuals="targetVisualCount">
    <canvas ref="canvas" tabindex="0" :class="{ 'map-panning': chordPanning }" aria-label="深圳技术大学三维校园模型，左键拖动旋转，同时按住左右键拖动平移，右键拖动平移，滚轮缩放" @contextmenu.prevent @keydown="onKeydown" />
    <div class="scene-labels">
      <svg class="label-leaders"><g v-for="label in labels" v-show="label.visible" :key="label.key"><line v-if="label.kind==='camera'" :x1="label.anchorX" :y1="label.anchorY" :x2="label.x" :y2="label.y-5"/><circle v-if="label.kind==='camera'" :cx="label.anchorX" :cy="label.anchorY" r="3"/></g></svg>
      <button v-for="label in labels" v-show="label.visible" :key="label.key" class="scene-pin" :class="[label.kind,{selected:label.selected,held:label.held}]" :style="{left:label.x+'px',top:label.y+'px'}" :aria-label="label.title" @pointerdown.stop @click="selectLabel(label)">
        <span class="pin-title"><Video v-if="label.kind==='camera'" :size="15"/><Navigation v-else :size="15"/><span class="pin-copy"><span>{{label.text}}</span><span v-if="label.detail" class="pin-detail">{{label.detail}}</span></span></span><i/>
      </button>
    </div>
    <div v-if="loading" class="scene-loading" role="status"><LoaderCircle class="spin" :size="22"/><span>正在载入校园模型…</span></div>
    <div v-else-if="loadError" class="scene-failure" role="alert"><span>{{loadError}}</span><button class="btn" @click="loadModel">重新加载模型</button></div>
    <div v-if="loaded" class="scene-zoom"><button :disabled="zoomInDisabled" aria-label="放大三维模型" title="放大" @click="zoomBy(1.2)"><Plus :size="20"/></button><button :disabled="zoomOutDisabled" aria-label="缩小三维模型" title="缩小" @click="zoomBy(1/1.2)"><Minus :size="20"/></button></div>
    <div v-if="loaded&&registered" class="scene-layers"><label><input v-model="showFrusta" type="checkbox" :disabled="!hasDirections"/>相机视域</label><label><input type="checkbox" :checked="showTrails" @change="setTrailsVisible(($event.target as HTMLInputElement).checked)"/>航迹</label><span v-if="following">正在跟随目标</span></div>
  </section>
</template>

<script setup lang="ts">
import {computed,onMounted,onUnmounted,ref,watch} from 'vue';
import {Video,Navigation,LoaderCircle,Plus,Minus} from 'lucide-vue-next';
import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {DRACOLoader} from 'three/addons/loaders/DRACOLoader.js';
import type {SpatialStatus,SpatialPoint} from '@/types/camera-types';
import type {SceneConfig,MonitorDevice,CameraDirection} from '@/types/monitor';
import {finitePoint,metricToCampus,validRegistration,appendObservation,type CampusObservation} from '@/lib/campus-registration';
import {stereoCampusFrame,type StereoCampusFrame} from '@/lib/stereo-campus-frame';
import {spatialDisplayTarget} from '@/lib/spatial-display';
import {cameraName} from '@/lib/product-format';
import {buildCampusGround} from '@/lib/campus-ground';
import {createTargetDrone,type TargetDroneVisual} from '@/lib/target-drone';

const props=defineProps<{spatial:SpatialStatus;detecting:boolean;connected?:boolean;selectedCameraId?:string|null;selectedTargetId?:string|null;sceneConfig:SceneConfig;devices:MonitorDevice[]}>();
const emit=defineEmits<{(event:'select-camera',id:string):void;(event:'select-target',id:string):void;(event:'focus-videos',ids:string[]):void;(event:'ready',value:{meshes:number;triangles:number}):void;(event:'error',message:string):void;(event:'configure'):void}>();
const container=ref<HTMLElement|null>(null),canvas=ref<HTMLCanvasElement|null>(null);
const sceneMode=ref<'2d'|'3d'>('3d'),orbiting=ref(false),following=ref<string|null>(null),loaded=ref(false),loading=ref(false),loadError=ref('');
const showTrails=ref(true),showFrusta=ref(true),zoomInDisabled=ref(false),zoomOutDisabled=ref(false),trailPointCount=ref(0);
const baselineMeters=computed(()=>{const value=props.spatial.diagnostics.baselineMeters;return props.spatial.diagnostics.calibrationReady!==false&&typeof value==='number'&&Number.isFinite(value)&&value>0?value:undefined;});
const stereoFrame=computed(()=>stereoCampusFrame(props.sceneConfig,baselineMeters.value));
const roofAnchorsValid=computed(()=>{const p=props.sceneConfig.stereoProjection;return !!p?.enabled&&finitePoint(p.camera1Anchor)&&finitePoint(p.camera2Anchor)&&Math.hypot(p.camera1Anchor.x-p.camera2Anchor.x,p.camera1Anchor.y-p.camera2Anchor.y,p.camera1Anchor.z-p.camera2Anchor.z)>0;});
const registered=computed(()=>validRegistration(props.sceneConfig,baselineMeters.value));
const measuredTargets=computed(()=>registered.value&&props.detecting&&props.connected!==false&&props.spatial.state==='ready'?props.spatial.targets.filter(finitePoint):[]);
const targets=computed(()=>measuredTargets.value.map(spatialDisplayTarget));
const selectedTarget=computed(()=>targets.value.find(target=>target.id===props.selectedTargetId)||targets.value[0]||null);
const canFollow=computed(()=>!!selectedTarget.value);
const hasDirections=computed(()=>Object.values(props.sceneConfig.cameraDirections||{}).some(validDirection));
type Label={key:string;id:string;kind:'camera'|'target';text:string;detail?:string;title:string;point:THREE.Vector3;visible:boolean;x:number;y:number;anchorX:number;anchorY:number;selected:boolean;held:boolean};
const labels=ref<Label[]>([]);
const targetVisualCount=ref(0);
const targetVisuals=new Map<string,TargetDroneVisual>();
let targetLayer:THREE.Group;
let renderer:THREE.WebGLRenderer|null=null,scene:THREE.Scene,camera:THREE.PerspectiveCamera|THREE.OrthographicCamera,controls:OrbitControls,model:THREE.Object3D|null=null,overlays:THREE.Group;
let ground:ReturnType<typeof buildCampusGround>|null=null;
let decoder:DRACOLoader|null=null,abort:AbortController|null=null,observer:ResizeObserver|null=null,frame=0,disposed=false,needsDraw=true,lastExpiry=0;
// Match the published author bird's-eye view; both modes use this same local model.
const DEFAULT_DIRECTION=new THREE.Vector3(-1.45,1,.5).normalize();
let span=1000,baseDistance=1800,aspect=1,orthoHeight=1000,defaultTarget=new THREE.Vector3(),lastDirection=DEFAULT_DIRECTION.clone(),modelBounds=new THREE.Box3(),viewEdited=false;
let projectedWidth=1000,projectedHeight=1000,planWidth=1000,planHeight=1000;
const history=new Map<string,CampusObservation[]>();
const chordPanning=ref(false);
let panEvents:AbortController|null=null,panPointerId:number|null=null,panX=0,panY=0;
const vector=(point:SpatialPoint)=>new THREE.Vector3(point.x,point.y,point.z);
const world=(point:SpatialPoint)=>vector(metricToCampus(point,props.sceneConfig,baselineMeters.value));
function assetUrl(relative:string){return new URL(relative,new URL(import.meta.env.BASE_URL,document.baseURI)).href;}
function validDirection(direction:CameraDirection|undefined):direction is CameraDirection{return !!direction&&[direction.yawDeg,direction.pitchDeg,direction.horizontalFovDeg,direction.verticalFovDeg,direction.rangeMeters].every(Number.isFinite)&&direction.horizontalFovDeg>0&&direction.horizontalFovDeg<179&&direction.verticalFovDeg>0&&direction.verticalFovDeg<179&&direction.rangeMeters>0;}
function disposeObject(object:THREE.Object3D){object.traverse(child=>{const mesh=child as THREE.Mesh;if(mesh.geometry)mesh.geometry.dispose();if(mesh.material)for(const material of Array.isArray(mesh.material)?mesh.material:[mesh.material]){(material as THREE.MeshBasicMaterial).map?.dispose();material.dispose();}});}
function requestDraw(){needsDraw=true;}
function makeControls(target:THREE.Vector3){controls?.dispose();controls=new OrbitControls(camera,canvas.value!);controls.target.copy(target);controls.enableDamping=true;controls.dampingFactor=.15;controls.enableRotate=sceneMode.value==='3d';controls.minDistance=span*.08;controls.maxDistance=span*5;controls.minZoom=.35;controls.maxZoom=12;controls.maxPolarAngle=sceneMode.value==='2d'?Math.PI:Math.PI*.48;controls.autoRotateSpeed=.35;controls.autoRotate=orbiting.value&&sceneMode.value==='3d';controls.addEventListener('change',requestDraw);controls.addEventListener('start',()=>{following.value=null;viewEdited=true;});controls.update();}
function beginChordPan(event: MouseEvent) {
  if (!loaded.value || !controls || chordPanning.value || (event.buttons & 3) !== 3) return;
  following.value = null;
  orbiting.value = false;
  viewEdited = true;
  // Recreate at the current pose to remove pending rotation and pan inertia.
  makeControls(controls.target.clone());
  controls.enabled = false;
  controls.enableDamping = false;
  chordPanning.value = true;
  panX = event.clientX;
  panY = event.clientY;
}
function endChordPan() {
  const pointerId = panPointerId;
  panPointerId = null;
  if (!chordPanning.value) return;
  chordPanning.value = false;
  controls.enabled = true;
  controls.enableDamping = true;
  if (pointerId !== null && canvas.value?.hasPointerCapture(pointerId)) {
    canvas.value.releasePointerCapture(pointerId);
  }
  requestDraw();
}
function onMapPointerDown(event: PointerEvent) {
  if (event.pointerType !== 'mouse' || event.target !== canvas.value) return;
  panPointerId = event.pointerId;
  beginChordPan(event);
}
function onMapMouseDown(event: MouseEvent) {
  // Browsers report the second mouse button as mousedown, without pointerdown.
  if (event.target === canvas.value && panPointerId !== null) beginChordPan(event);
}
function onMapPointerMove(event: PointerEvent) {
  if (event.pointerType !== 'mouse' || event.pointerId !== panPointerId) return;
  if (event.buttons === 0) {
    endChordPan();
    return;
  }
  beginChordPan(event);
  if (!chordPanning.value) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if ((event.buttons & 3) === 3) {
    controls.pan(event.clientX - panX, event.clientY - panY);
  }
  panX = event.clientX;
  panY = event.clientY;
}
function onMapPointerEnd(event: PointerEvent) {
  if (event.pointerId === panPointerId) endChordPan();
}
function connectMapPan() {
  panEvents = new AbortController();
  const options = {capture: true, signal: panEvents.signal};
  document.addEventListener('pointerdown', onMapPointerDown, options);
  document.addEventListener('mousedown', onMapMouseDown, options);
  document.addEventListener('pointermove', onMapPointerMove, options);
  document.addEventListener('pointerup', onMapPointerEnd, options);
  document.addEventListener('pointercancel', onMapPointerEnd, options);
  canvas.value!.addEventListener('lostpointercapture', onMapPointerEnd, options);
  window.addEventListener('blur', endChordPan, {signal: panEvents.signal});
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) endChordPan();
  }, {signal: panEvents.signal});
}
function measureModelProjection(){if(!model)return;const right=new THREE.Vector3().crossVectors(new THREE.Vector3(0,1,0),DEFAULT_DIRECTION).normalize(),up=new THREE.Vector3().crossVectors(DEFAULT_DIRECTION,right).normalize(),point=new THREE.Vector3();let minH=Infinity,maxH=-Infinity,minV=Infinity,maxV=-Infinity,minDepth=Infinity,maxDepth=-Infinity;model.updateMatrixWorld(true);model.traverse(child=>{const mesh=child as THREE.Mesh;if(!mesh.isMesh)return;const position=mesh.geometry.attributes.position;for(let i=0;i<position.count;i++){point.fromBufferAttribute(position,i).applyMatrix4(mesh.matrixWorld);const h=point.dot(right),v=point.dot(up),depth=point.dot(DEFAULT_DIRECTION);minH=Math.min(minH,h);maxH=Math.max(maxH,h);minV=Math.min(minV,v);maxV=Math.max(maxV,v);minDepth=Math.min(minDepth,depth);maxDepth=Math.max(maxDepth,depth);}});projectedWidth=maxH-minH;projectedHeight=maxV-minV;defaultTarget=right.multiplyScalar((minH+maxH)/2).addScaledVector(up,(minV+maxV)/2).addScaledVector(DEFAULT_DIRECTION,(minDepth+maxDepth)/2);}
function planUp(){return new THREE.Vector3(-lastDirection.x,0,-lastDirection.z).normalize();}
function measurePlanProjection(){
 if(!model)return;
 const right=new THREE.Vector3().crossVectors(planUp(),new THREE.Vector3(0,1,0)),up=planUp(),point=new THREE.Vector3();
 let minH=Infinity,maxH=-Infinity,minV=Infinity,maxV=-Infinity;
 model.traverse(child=>{const mesh=child as THREE.Mesh;if(!mesh.isMesh)return;const positions=mesh.geometry.attributes.position;for(let i=0;i<positions.count;i++){point.fromBufferAttribute(positions,i).applyMatrix4(mesh.matrixWorld);const h=point.dot(right),v=point.dot(up);minH=Math.min(minH,h);maxH=Math.max(maxH,h);minV=Math.min(minV,v);maxV=Math.max(maxV,v);}});
 planWidth=maxH-minH;planHeight=maxV-minV;
}
function fitDimensions(){if(modelBounds.isEmpty())return;baseDistance=span*2;orthoHeight=(sceneMode.value==='2d'?Math.max(planHeight,planWidth/aspect):Math.max(projectedHeight,projectedWidth/aspect))*1.09;}
function resize(){if(!renderer||!container.value)return;const width=container.value.clientWidth,height=container.value.clientHeight;if(!width||!height)return;aspect=width/height;renderer.setSize(width,height,false);fitDimensions();if(camera instanceof THREE.PerspectiveCamera)camera.aspect=aspect;else{camera.left=-orthoHeight*aspect/2;camera.right=orthoHeight*aspect/2;camera.top=orthoHeight/2;camera.bottom=-orthoHeight/2;}if(loaded.value&&!viewEdited&&!following.value&&!orbiting.value){camera.position.copy(defaultTarget).addScaledVector(sceneMode.value==='2d'?new THREE.Vector3(0,1,0):DEFAULT_DIRECTION,sceneMode.value==='2d'?span*2:baseDistance);controls.target.copy(defaultTarget);camera.lookAt(defaultTarget);}camera.updateProjectionMatrix();requestDraw();}
async function loadModel(){if(loading.value||disposed||!renderer)return;loading.value=true;loadError.value='';abort?.abort();abort=new AbortController();try{
 const response=await fetch(assetUrl('models/sztu-author.glb'),{signal:abort.signal});if(!response.ok)throw Error('校园模型读取失败（'+response.status+'）');const bytes=await response.arrayBuffer();
 decoder?.dispose();decoder=new DRACOLoader();decoder.setDecoderPath(assetUrl('models/draco/'));decoder.setWorkerLimit(4);const loader=new GLTFLoader();loader.setDRACOLoader(decoder);const gltf=await loader.parseAsync(bytes,assetUrl('models/'));
 if(disposed){disposeObject(gltf.scene);return;}if(model){scene.remove(model);disposeObject(model);}model=gltf.scene;scene.add(model);
 const box=new THREE.Box3().setFromObject(model),size=box.getSize(new THREE.Vector3());modelBounds.copy(box);span=Math.max(size.x,size.z,size.y);measureModelProjection();fitDimensions();
 ground=buildCampusGround(model);
 let meshes=0,triangles=0;model.traverse(child=>{if((child as THREE.Mesh).isMesh){const mesh=child as THREE.Mesh;meshes++;triangles+=(mesh.geometry.index?.count||mesh.geometry.attributes.position.count)/3;}});
 loaded.value=true;resetView();rebuildOverlays();emit('ready',{meshes,triangles});
 }catch(error){if(disposed||(error as Error).name==='AbortError')return;loadError.value=(error as Error).message||'校园模型加载失败';emit('error',loadError.value);}finally{loading.value=false;}}
function switchMode(mode:'2d'|'3d'){if(!renderer||mode===sceneMode.value)return;endChordPan();const target=controls.target.clone(),distance=camera.position.distanceTo(target),zoom=camera instanceof THREE.OrthographicCamera?camera.zoom:baseDistance/distance;if(sceneMode.value==='3d')lastDirection=camera.position.clone().sub(target).normalize();sceneMode.value=mode;orbiting.value=false;if(mode==='2d')measurePlanProjection();fitDimensions();
 if(mode==='2d'){camera=new THREE.OrthographicCamera(-orthoHeight*aspect/2,orthoHeight*aspect/2,orthoHeight/2,-orthoHeight/2,.1,span*20);camera.position.copy(target).add(new THREE.Vector3(0,span*2,0));camera.up.copy(planUp());camera.zoom=Math.max(.35,Math.min(12,zoom));}
 else{camera=new THREE.OrthographicCamera(-orthoHeight*aspect/2,orthoHeight*aspect/2,orthoHeight/2,-orthoHeight/2,.1,span*12);camera.position.copy(target).addScaledVector(lastDirection,baseDistance);camera.zoom=Math.max(.35,Math.min(12,zoom));camera.up.set(0,1,0);}
 camera.lookAt(target);makeControls(target);resize();}
function resetView(){
 if(!controls||!loaded.value)return false;
 endChordPan();viewEdited=false;lastDirection.copy(DEFAULT_DIRECTION);
 if(sceneMode.value==='2d')measurePlanProjection();
 fitDimensions();following.value=null;orbiting.value=false;camera.zoom=1;
 const target=defaultTarget.clone();
 if(sceneMode.value==='2d'){camera.position.copy(target).add(new THREE.Vector3(0,span*2,0));camera.up.copy(planUp());}
 else{camera.position.copy(target).addScaledVector(lastDirection,baseDistance);camera.up.set(0,1,0);}
 camera.lookAt(target);camera.near=camera instanceof THREE.PerspectiveCamera?span*.005:.1;camera.far=span*12;camera.updateProjectionMatrix();
 // A fresh controller clears pending drag/pan damping and auto-orbit deltas.
 // Moving the camera alone leaves those deltas active on the next frame.
 makeControls(target);resize();requestDraw();return true;
}
function zoomBy(factor:number){if(!controls||!Number.isFinite(factor)||factor<=0)return;viewEdited=true;if(camera instanceof THREE.OrthographicCamera){camera.zoom=THREE.MathUtils.clamp(camera.zoom*factor,.35,12);camera.updateProjectionMatrix();}else{const offset=camera.position.clone().sub(controls.target),distance=THREE.MathUtils.clamp(offset.length()/factor,span*.08,span*5);camera.position.copy(controls.target).add(offset.setLength(distance));}controls.update();requestDraw();}
function toggleOrbit(){if(!controls||sceneMode.value==='2d'||!loaded.value)return false;orbiting.value=!orbiting.value;controls.autoRotate=orbiting.value;following.value=null;requestDraw();return orbiting.value;}
function focusTarget(id?:string|null){const target=targets.value.find(target=>target.id===(id||props.selectedTargetId));if(!target){emit('error','当前没有可跟随的有效定位目标');return false;}following.value=target.id;orbiting.value=false;controls.autoRotate=false;follow();return true;}
function follow(){const target=targets.value.find(target=>target.id===following.value);if(!target){following.value=null;return;}const point=world(target),offset=camera.position.clone().sub(controls.target);controls.target.copy(point);camera.position.copy(point).add(offset);controls.update();requestDraw();}
function setTrailsVisible(value:boolean){showTrails.value=value;history.clear();rebuildOverlays();}
function line(points:THREE.Vector3[],color:number,opacity=1){return new THREE.Line(new THREE.BufferGeometry().setFromPoints(points),new THREE.LineBasicMaterial({color,transparent:opacity<1,opacity,depthTest:false}));}
function cameraCoordinateText(id:string){
 const projection=props.sceneConfig.stereoProjection;
 if(!roofAnchorsValid.value||!projection||!['camera1','camera2'].includes(id))return undefined;
 const half=vector(projection.camera1Anchor).distanceTo(vector(projection.camera2Anchor))*.5;
 return '(0.0, '+((id==='camera1'?1:-1)*half).toFixed(1)+', 0.0) m';
}
function drawOriginMarker(frame:StereoCampusFrame){
 const origin=vector(frame.origin);
 const marker=new THREE.Mesh(new THREE.SphereGeometry(span*.003,12,8),new THREE.MeshBasicMaterial({color:0x304b6a,depthTest:false}));marker.position.copy(origin);overlays.add(marker);
}
function frustum(point:SpatialPoint,direction:CameraDirection){const yaw=direction.yawDeg*Math.PI/180,pitch=direction.pitchDeg*Math.PI/180,forward=new THREE.Vector3(Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),Math.cos(yaw)*Math.cos(pitch)),left=new THREE.Vector3(Math.cos(yaw),0,-Math.sin(yaw)),up=new THREE.Vector3().crossVectors(forward,left).normalize(),range=direction.rangeMeters,center=new THREE.Vector3(point.x,point.y,point.z).addScaledVector(forward,range),w=range*Math.tan(direction.horizontalFovDeg*Math.PI/360),h=range*Math.tan(direction.verticalFovDeg*Math.PI/360),origin=world(point),corners=[[-1,-1],[1,-1],[1,1],[-1,1]].map(([x,y])=>world(center.clone().addScaledVector(left,x*w).addScaledVector(up,y*h)));
 const positions:number[]=[];for(let i=0;i<4;i++)positions.push(...origin.toArray(),...corners[i].toArray(),...corners[(i+1)%4].toArray());const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));overlays.add(new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({color:0x2fbbf7,transparent:true,opacity:.1,side:THREE.DoubleSide,depthWrite:false})));for(const corner of corners)overlays.add(line([origin,corner],0x159fdf,.38));overlays.add(line([...corners,corners[0]],0x159fdf,.38));}
function rebuildOverlays(){if(!overlays)return;for(const child of [...overlays.children]){overlays.remove(child);disposeObject(child);}labels.value=[];trailPointCount.value=0;if((!registered.value&&!roofAnchorsValid.value)||!loaded.value){history.clear();following.value=null;requestDraw();return;}
 if(stereoFrame.value)drawOriginMarker(stereoFrame.value);
 const next:Label[]=[];const readyCameras=!['uncalibrated','error'].includes(props.spatial.state)?props.spatial.cameras:{};
 for(const device of props.devices){const point=(readyCameras as Record<string,SpatialPoint>)[device.id]||props.sceneConfig.cameraPositions?.[device.id];const anchor=roofAnchorsValid.value?(device.id==='camera1'?props.sceneConfig.stereoProjection!.camera1Anchor:device.id==='camera2'?props.sceneConfig.stereoProjection!.camera2Anchor:null):null;if(!anchor&&!finitePoint(point))continue;const position=anchor?vector(anchor):world(point!),selected=props.selectedCameraId===device.id,name=cameraName(device.id),coordinates=cameraCoordinateText(device.id);const marker=new THREE.Mesh(new THREE.SphereGeometry(span*.0028,12,8),new THREE.MeshBasicMaterial({color:selected?0x005bff:0x297af2,depthTest:false}));marker.position.copy(position);marker.renderOrder=10;overlays.add(marker);next.push({key:'camera:'+device.id,id:device.id,kind:'camera',text:name,detail:coordinates,title:name+(coordinates?' '+coordinates:''),point:position,visible:true,x:0,y:0,anchorX:0,anchorY:0,selected,held:false});const direction=props.sceneConfig.cameraDirections?.[device.id];if(registered.value&&finitePoint(point)&&showFrusta.value&&validDirection(direction))frustum(point,direction);}
  for(const target of targets.value){const position=world(target),held=target.trackingState!=='measured';const height=ground?.heightAboveGround(position)??null;const heightText='距地'+(height===null?'—':height.toFixed(1))+'m';const rangeText=(target.rangeMeters*(stereoFrame.value?.scale??1)).toFixed(1)+' m';next.push({key:'target:'+target.id,id:target.id,kind:'target',text:(target.label||target.id)+' · '+rangeText+' · '+heightText,detail:'方位 '+target.azimuthDeg.toFixed(1)+'° · 俯仰 '+target.elevationDeg.toFixed(1)+'°',title:(target.label||target.id)+' · '+heightText+' · 方位 '+target.azimuthDeg.toFixed(1)+'° · 俯仰 '+target.elevationDeg.toFixed(1)+'°',point:position,visible:true,x:0,y:0,anchorX:0,anchorY:0,selected:props.selectedTargetId===target.id,held});
  if(showTrails.value){const points=(history.get(target.id)||[]).filter(item=>Date.now()-item.receivedAt<=60_000);history.set(target.id,points);trailPointCount.value+=points.length;let segment:THREE.Vector3[]=[];for(let i=0;i<points.length;i++){if(i&&points[i].receivedAt-points[i-1].receivedAt>4000){if(segment.length>1)overlays.add(line(segment,0x0877ff));segment=[];}segment.push(world(points[i]));}if(segment.length>1)overlays.add(line(segment,0x0877ff));}
 }
 labels.value=next;if(following.value)follow();requestDraw();}
function observeTargets(){if(!registered.value||!props.detecting||props.spatial.state!=='ready'){history.clear();following.value=null;}else{const active=new Set(targets.value.map(target=>target.id));for(const id of history.keys())if(!active.has(id))history.delete(id);if(showTrails.value){const now=Date.now();for(const target of measuredTargets.value)if(target.trackingState==='measured')history.set(target.id,appendObservation(history.get(target.id)||[],target,now));}}rebuildOverlays();}
function selectLabel(label:Label){if(label.kind==='camera')emit('select-camera',label.id);else emit('select-target',label.id);}
function updateLabels(){
 if(!container.value)return;
 const width=container.value.clientWidth,height=container.value.clientHeight;camera.updateMatrixWorld();
 const occupied:Array<{x:number;y:number;width:number;height:number}>=[];
 for(const label of [...labels.value].sort((a,b)=>Number(b.selected)-Number(a.selected))){
  const p=label.point.clone().project(camera);label.visible=p.z>=-1&&p.z<=1&&(label.kind==='target'||(Math.abs(p.x)<1.05&&Math.abs(p.y)<1.05));
  label.anchorX=(p.x*.5+.5)*width;label.anchorY=(-p.y*.5+.5)*height;
  if(!label.visible)continue;
  const boxWidth=Math.max(65,Math.min(280,Math.max(label.text.length,label.detail?.length??0)*10+36)),boxHeight=label.detail?48:29;
  let chosen={x:Math.max(boxWidth/2+6,Math.min(width-boxWidth/2-6,label.anchorX)),y:Math.max(boxHeight+12,Math.min(height-55,label.anchorY+(label.kind==='target'?-40:-12)))};
  for(const [dx,dy] of [[0,-12],[-65,-12],[65,-12],[0,-48],[-80,-48],[80,-48],[0,52],[-80,52],[80,52],[0,-84]]){
   if(label.kind==='target')break;
   const x=Math.max(boxWidth/2+6,Math.min(width-boxWidth/2-6,label.anchorX+dx)),y=Math.max(boxHeight+12,Math.min(height-55,label.anchorY+dy));
   const rect={x:x-boxWidth/2,y:y-boxHeight,width:boxWidth,height:boxHeight};
   if(!occupied.some(other=>rect.x<other.x+other.width+6&&rect.x+rect.width+6>other.x&&rect.y<other.y+other.height+5&&rect.y+rect.height+5>other.y)){chosen={x,y};break;}
  }
  label.x=chosen.x;label.y=chosen.y;occupied.push({x:chosen.x-boxWidth/2,y:chosen.y-boxHeight,width:boxWidth,height:boxHeight});
 }
 const zoom=camera instanceof THREE.OrthographicCamera?camera.zoom:baseDistance/camera.position.distanceTo(controls.target);
 zoomInDisabled.value=camera instanceof THREE.OrthographicCamera?zoom>=12-.001:camera.position.distanceTo(controls.target)<=span*.0801;
 zoomOutDisabled.value=camera instanceof THREE.OrthographicCamera?zoom<=.3501:camera.position.distanceTo(controls.target)>=span*4.999;
}

function prepareTargetVisuals(){targetLayer=new THREE.Group();targetLayer.name='real-target-visuals';scene.add(targetLayer);}
function updateTargetVisuals(now:number){
 if(!targetLayer||!camera)return;
 const current=loaded.value?targets.value:[];
 const ids=new Set(current.map(target=>target.id));
 for(const [id,visual] of targetVisuals)if(!ids.has(id)){visual.dispose();targetVisuals.delete(id);requestDraw();}
 const height=Math.max(1,container.value?.clientHeight||1);
 for(const target of current){
  let visual=targetVisuals.get(target.id);
  if(!visual){visual=createTargetDrone();targetVisuals.set(target.id,visual);targetLayer.add(visual.object);}
  const position=world(target);
  const unitsPerPixel=camera instanceof THREE.OrthographicCamera?(camera.top-camera.bottom)/camera.zoom/height:2*camera.position.distanceTo(position)*Math.tan(camera.fov*Math.PI/360)/height;
  // A map symbol only: position is exactly the original display-time target.
  // No course, trajectory, delay or synthetic coordinates are generated here.
  visual.update(position,0,now/1000,props.detecting,unitsPerPixel);
 }
 targetVisualCount.value=targetVisuals.size;
 if(targetVisuals.size)requestDraw();
}
function getTargetVisualState(){return [...targetVisuals].map(([id,visual])=>({id,position:visual.object.position.toArray(),visible:visual.object.visible}));}
function getTrailState(){return [...history].map(([id,points])=>({id,points:points.map(point=>({...point}))}));}

function tick(now:number){if(disposed)return;const changed=controls?.update();if(now-lastExpiry>1000){lastExpiry=now;if(showTrails.value&&history.size)rebuildOverlays();}if(camera)updateTargetVisuals(now);if(renderer&&camera&&(needsDraw||changed||controls.autoRotate)){needsDraw=false;renderer.render(scene,camera);updateLabels();}frame=requestAnimationFrame(tick);}
function onKeydown(event:KeyboardEvent){if(event.ctrlKey||event.altKey||event.metaKey)return;if(['+','=','-','Home'].includes(event.key)){event.preventDefault();if(event.key==='Home')resetView();else zoomBy(event.key==='-'?1/1.2:1.2);}else if(event.key==='Escape'){following.value=null;orbiting.value=false;if(controls)controls.autoRotate=false;}}
// Preserve the source voxel geometry, including gaps between vegetation planes.
// Linear exposure lifts its original colors within the light product theme.
onMounted(()=>{try{renderer=new THREE.WebGLRenderer({canvas:canvas.value!,antialias:true,alpha:false});renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,2));renderer.setClearColor(0xe4ebf4);renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.LinearToneMapping;renderer.toneMappingExposure=1.45;scene=new THREE.Scene();scene.add(new THREE.AmbientLight(0xffffff,1.7));const sun=new THREE.DirectionalLight(0xffffff,1.1);sun.position.set(-400,1000,300);scene.add(sun);overlays=new THREE.Group();scene.add(overlays);prepareTargetVisuals();camera=new THREE.OrthographicCamera(-500,500,500,-500,.1,20000);camera.position.set(1000,1300,1000);makeControls(defaultTarget);connectMapPan();observer=new ResizeObserver(resize);observer.observe(container.value!);resize();frame=requestAnimationFrame(tick);void loadModel();}catch(error){loadError.value='无法初始化三维渲染：'+(error as Error).message;emit('error',loadError.value);}});
onUnmounted(()=>{disposed=true;panEvents?.abort();endChordPan();abort?.abort();observer?.disconnect();cancelAnimationFrame(frame);controls?.dispose();decoder?.dispose();for(const visual of targetVisuals.values())visual.dispose();targetVisuals.clear();if(scene)disposeObject(scene);renderer?.dispose();});
watch(()=>[props.spatial,props.detecting,props.connected],observeTargets,{deep:true});
watch(()=>props.sceneConfig,()=>{history.clear();rebuildOverlays();},{deep:true});
watch(()=>[props.devices,props.selectedCameraId,props.selectedTargetId,showFrusta.value],rebuildOverlays,{deep:true});
defineExpose({getTargetVisualState,getTrailState,switchMode,resetView,zoomBy,toggleOrbit,focusTarget,setTrailsVisible,sceneMode,orbiting,following,canFollow,zoomInDisabled,zoomOutDisabled,getViewState:()=>({position:camera.position.toArray(),target:controls.target.toArray(),mode:sceneMode.value,zoom:camera.zoom,defaultDistance:baseDistance}),getSpatialViewState:()=>({frame:stereoFrame.value,registered:registered.value,markers:labels.value.map(label=>({id:label.id,kind:label.kind,position:label.point.toArray(),visible:label.visible})),rays:overlays?.children.filter(child=>child.userData.kind==='range-ray').length||0})});
</script>

<style scoped>
.campus-scene{position:relative;width:100%;height:100%;min-height:260px;overflow:hidden;background:#e4ebf4;border-radius:9px;isolation:isolate}.campus-scene>canvas{width:100%;height:100%;display:block;touch-action:none;outline:none}.campus-scene>canvas.map-panning{cursor:grabbing!important}.campus-scene>canvas:focus-visible{outline:2px solid #1671ff;outline-offset:-3px}.scene-labels{position:absolute;inset:0;pointer-events:none}.scene-pin{position:absolute;pointer-events:auto;border:0;background:none;padding:0;transform:translate(-50%,-100%);display:grid;justify-items:center;gap:3px;cursor:pointer;filter:drop-shadow(0 2px 3px #23385a30)}.pin-title{display:flex;gap:5px;align-items:center;white-space:nowrap;border-radius:5px;padding:4px 7px;border:1px solid #6c91c3;background:#fff;color:#172844;font-size:13px;font-weight:650}.label-leaders{position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none}.label-leaders line{stroke:#347bea;stroke-width:1;opacity:.7}.label-leaders circle{fill:#0767ff;stroke:white;stroke-width:1.5}.scene-pin i{display:none;width:9px;height:9px;border:2px solid #fff;border-radius:50%;background:#1268ff}.scene-pin.selected .pin-title,.scene-pin.target .pin-title{background:#0767ff;color:#fff;border-color:#0767ff}.scene-pin.held .pin-title{background:#6e7c8f;border-color:#6e7c8f}.scene-loading,.scene-failure{position:absolute;inset:0;display:flex;gap:12px;align-items:center;justify-content:center;color:#4f6380;background:#e7edf4e6}.scene-failure{flex-direction:column;padding:24px;text-align:center}.scene-status{position:absolute;top:12px;left:12px;display:flex;align-items:center;gap:6px;border:1px solid #d6dfeb;border-radius:6px;background:#fffffff0;padding:7px 9px;color:#506580;font-size:12px;cursor:pointer}.scene-zoom{position:absolute;right:12px;bottom:125px;display:grid;box-shadow:0 2px 5px #21364e20;border:1px solid #d1dbea;border-radius:6px;overflow:hidden}.scene-zoom button{display:grid;place-items:center;width:35px;height:35px;border:0;background:white;color:#1a2e49;cursor:pointer}.scene-zoom button+button{border-top:1px solid #e3e9f2}.scene-zoom button:disabled{color:#b3bfce;cursor:default}.scene-axis{position:absolute;right:10px;bottom:38px;width:72px;height:72px;background:#ffffffec;border:1px solid #d4deeb;border-radius:9px;pointer-events:none}.scene-axis svg{width:100%;height:100%;font:600 12px 'Yuntong Sans',sans-serif}.scene-layers{position:absolute;bottom:10px;left:12px;display:flex;align-items:center;gap:14px;font-size:12px;color:#3e5470}.scene-layers label{display:flex;align-items:center;gap:4px;background:#ffffffc9;border-radius:4px;padding:3px}.scene-layers input{accent-color:#1268ff;width:14px;height:14px}.target-summary{position:absolute;left:12px;bottom:43px;right:95px;display:flex;align-items:center;flex-wrap:wrap;gap:10px;border:1px solid #d1dfef;border-radius:6px;background:#fffffff2;padding:8px 10px;font-size:12px;color:#354966;box-shadow:0 2px 7px #29415b14}.target-summary strong{color:#14243b}.target-summary button{display:inline-flex;align-items:center;gap:4px;border:0;border-radius:4px;background:#eaf2ff;color:#0767ff;font:inherit;cursor:pointer;padding:4px 6px}.spin{animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.spin{animation:none}}
</style>
<style scoped>
.pin-copy{display:grid;gap:2px;text-align:left;line-height:1.3}.pin-detail{font-size:12px;font-weight:500;opacity:.95}
.scene-zoom{bottom:48px}
.scene-pin.target .pin-title{transform:scale(.75);transform-origin:center bottom;box-shadow:0 2px 7px #23385a33}
</style>
