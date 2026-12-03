<template><Teleport to="body"><div v-if="open" class="monitor-modal-backdrop" @click.self="$emit('close')"><section class="monitor-modal scene-registration" role="dialog" aria-modal="true" aria-label="模型坐标配准"><header><div><h2>模型坐标配准</h2><small>校园模型配准与相机定位配置</small></div><button class="icon-button" aria-label="关闭配准窗口" @click="$emit('close')"><X :size="20"/></button></header>
  <nav class="registration-sections" aria-label="配准设置">
    <button v-for="section in availableSections" :key="section.id" class="btn" type="button"
      :aria-pressed="activeSection === section.id" @click="selectSection(section.id)">
      {{ section.label }}
    </button>
  </nav>
  <div ref="modalBody" class="monitor-modal-body">
  <form v-show="activeSection === 'campus'" aria-label="校园模型坐标配置" @submit.prevent="save">
    <fieldset :disabled="busy||!formReady||!auth.can('devices')">
      <p v-if="loading" class="dialog-note" role="status">正在读取已保存的配准配置…</p>
      <section class="rooftop-registration" aria-label="双目相机地图配准">
        <label class="registered-check"><input :checked="rooftopEnabled" type="checkbox" @change="setRooftopEnabled(($event.target as HTMLInputElement).checked)"/>按两相机地图位置进行配准</label>
        <p class="registration-description">室外预设位于图示教学楼南侧灰色平台：图示左侧为 Camera2，右侧为 Camera1，间距采用 2026-12-02 外参中的 30.46624 m。两光学中心连线中点为原点，Y 轴从 Camera2 指向 Camera1，Z 轴向上，X 轴向前。</p>
        <p class="dialog-note muted">地图按“地图两相机间距 / 配置基线”统一映射位置和距离。室外预设与本次外参配套时比例为 1:1，地图距离与双目米制测距一致；方位角、俯仰角保持不变。</p>
        <button class="btn" type="button" @click="useRooftopPreset">使用室外标定相机位置</button>
        <dl v-if="projectionFrame" class="projection-values">
          <div><dt>配置基线</dt><dd>{{projectionFrame.baselineMeters.toFixed(3)}} m</dd></div>
          <div><dt>地图两相机间距</dt><dd>{{projectionFrame.mapBaselineMeters.toFixed(2)}} m</dd></div>
          <div><dt>地图比例</dt><dd>{{projectionFrame.scale.toFixed(3)}} 倍</dd></div>
        </dl>
        <p v-else-if="rooftopEnabled" class="dialog-note" role="status">等待有效的双目标定基线；地图位置可先保存，获得有效定位后显示目标。</p>
        <p v-if="projectionFrame&&projectionFrame.upTiltDeg>0.1" class="dialog-note muted">两相机地图锚点高度不同，局部 Z 轴取与相机连线正交且最接近竖直向上的方向。</p>
        <details v-if="form.stereoProjection" class="anchor-settings">
          <summary>高级：调整相机光学中心锚点</summary>
          <p class="dialog-note muted">以下使用模型固有坐标（Y 向上），单位为模型米；与展示坐标 X 前 / Y 左 / Z 上的轴名称不同。</p>
          <div v-for="(key,index) in anchorKeys" :key="key" class="anchor-camera">
            <strong>Camera{{index+1}}</strong>
            <div class="field-triple"><label v-for="axis in axes" :key="axis" class="form-field">Camera{{index+1}} 模型 {{axis.toUpperCase()}}<input v-model.number="form.stereoProjection[key][axis]" type="number" step="any" required/></label></div>
          </div>
        </details>
      </section>
      <details class="manual-registration" :open="!rooftopEnabled">
        <summary>原手工校园配准参数{{rooftopEnabled?'（关闭相机地图配准后使用）':''}}</summary>
        <p class="registration-description">模型位置 = 原点 + Y 轴旋转 × 定位坐标 × 比例。此手工模式的模型坐标与现场坐标均以 Y 为竖直方向；原有参数会保留。</p>
        <div class="field-triple"><label v-for="axis in axes" :key="axis" class="form-field">模型原点 {{axis.toUpperCase()}}<input v-model.number="form.origin[axis]" type="number" step="any" required/></label></div>
        <div class="field-pair"><label class="form-field">坐标旋转（°）<input v-model.number="form.yawDeg" type="number" step="any" required/></label><label class="form-field">模型单位 / 米<input v-model.number="form.scale" type="number" min="0.000001" step="any" required/></label></div>
        <label class="registered-check"><input v-model="form.registered" type="checkbox"/>已确认上述手工配准参数，启用空间叠加</label>
        <div class="registration-camera">
          <h3>相机点位与视域</h3><select v-model="cameraId" aria-label="配准相机"><option v-for="device in monitor.devices" :key="device.id" :value="device.id">{{device.code}} · {{device.label}}</option></select>
          <p class="dialog-note muted">Camera1 / Camera2 优先使用定位服务的标定坐标；其他相机在此填写同一米制坐标系中的测量值。</p>
          <label class="registered-check"><input v-model="positionEnabled" type="checkbox"/>保存该相机的测量坐标</label>
          <div v-if="positionEnabled" class="field-triple"><label v-for="axis in axes" :key="axis" class="form-field">{{axis.toUpperCase()}}（米）<input v-model.number="position[axis]" type="number" step="any" required/></label></div>
          <label class="registered-check"><input v-model="directionEnabled" type="checkbox"/>已知该相机朝向与视场角</label>
          <template v-if="directionEnabled">
            <div class="field-pair"><label class="form-field">水平朝向（°）<input v-model.number="direction.yawDeg" type="number" step="any" required/></label><label class="form-field">俯仰角（°）<input v-model.number="direction.pitchDeg" type="number" min="-90" max="90" step="any" required/></label></div>
            <div class="field-triple"><label class="form-field">水平视角（°）<input v-model.number="direction.horizontalFovDeg" type="number" min="1" max="179" step="any" required/></label><label class="form-field">垂直视角（°）<input v-model.number="direction.verticalFovDeg" type="number" min="1" max="179" step="any" required/></label><label class="form-field">视域距离（米）<input v-model.number="direction.rangeMeters" type="number" min="0.1" step="any" required/></label></div>
          </template>
          <button class="btn" type="button" @click="applyCamera">应用到当前配准表</button><small v-if="cameraApplied" class="field-confirmation">已加入，点击下方“保存配准”写入配置。</small>
        </div>
      </details>
      <p v-if="error" class="error-banner" role="alert">{{error}}</p>
      <div class="dialog-actions"><button class="btn" type="button" @click="$emit('close')">取消</button><button class="btn primary" :disabled="busy">{{busy?'正在保存…':'保存配准'}}</button></div>
    </fieldset>
  </form>
    <DeviceManage v-if="calibrationOpened && auth.can('devices')" v-show="activeSection === 'stereo'" embedded />
    <StereoDeviceStatus v-if="statusOpened" v-show="activeSection === 'devices'"
      :active="activeSection === 'devices'" @edit="emit('edit-device', $event)" />
  </div>
</section></div></Teleport></template>
<script setup lang="ts">
import {computed, nextTick, ref, watch} from 'vue';
import {X} from 'lucide-vue-next';
import DeviceManage from '@/views/DeviceManage.vue';
import StereoDeviceStatus from '@/components/StereoDeviceStatus.vue';
import {useDialogFocus} from '@/lib/dialog-focus';
import {stereoCampusFrame} from '@/lib/stereo-campus-frame';
import {createRooftopProjection} from '@/lib/campus-rooftop-preset';
import {useMonitorStore} from '@/stores/monitor';import {useCameraStore} from '@/stores/camera';import {useAuthStore} from '@/stores/auth';import {emptySceneConfig,type CameraDirection} from '@/types/monitor';
const props=defineProps<{open:boolean}>(),emit=defineEmits<{close:[];'edit-device':[id:string]}>(),monitor=useMonitorStore(),camera=useCameraStore(),auth=useAuthStore();
useDialogFocus(()=>props.open,'.scene-registration',()=>emit('close'));

const sections = [
  {id: 'campus', label: '校园模型配准'},
  {id: 'stereo', label: '双目相机标定'},
  {id: 'devices', label: '设备状态'},
] as const;
type Section = (typeof sections)[number]['id'];
const availableSections = computed(() => sections.filter(section => section.id !== 'stereo' || auth.can('devices')));
const activeSection = ref<Section>('campus');
const calibrationOpened = ref(false), statusOpened = ref(false);
const modalBody = ref<HTMLElement>();
function selectSection(section: Section) {
  activeSection.value = section;
  if (section === 'stereo') calibrationOpened.value = true;
  if (section === 'devices') statusOpened.value = true;
  void nextTick(() => { if (modalBody.value) modalBody.value.scrollTop = 0; });
}
watch(() => props.open, open => {
  if (open) {
    calibrationOpened.value = false;
    statusOpened.value = false;
    selectSection('campus');
  }
});
const axes=['x','y','z'] as const,form=ref(emptySceneConfig()),cameraId=ref(''),busy=ref(false),error=ref(''),positionEnabled=ref(false),directionEnabled=ref(false),cameraApplied=ref(false),position=ref({x:0,y:0,z:0}),direction=ref<CameraDirection>({yawDeg:0,pitchDeg:0,horizontalFovDeg:60,verticalFovDeg:40,rangeMeters:100});
const anchorKeys=['camera1Anchor','camera2Anchor'] as const;
const rooftopEnabled=computed(()=>form.value.stereoProjection?.enabled===true);
const projectionFrame=computed(()=>{
  const diagnostics=camera.status.spatial.diagnostics,baseline=diagnostics.baselineMeters;
  return stereoCampusFrame(form.value,diagnostics.calibrationReady===true&&typeof baseline==='number'?baseline:undefined);
});
function setRooftopEnabled(enabled:boolean){
  if(form.value.stereoProjection)form.value.stereoProjection.enabled=enabled;
  else if(enabled)form.value.stereoProjection=createRooftopProjection();
}
function useRooftopPreset(){form.value.stereoProjection=createRooftopProjection();}
const loading=ref(false),formReady=ref(false);let loadGeneration=0;
function loadCamera(){const p=form.value.cameraPositions?.[cameraId.value],d=form.value.cameraDirections?.[cameraId.value];positionEnabled.value=!!p;directionEnabled.value=!!d;position.value=p?{...p}:{x:0,y:0,z:0};direction.value=d?{...d}:{yawDeg:0,pitchDeg:0,horizontalFovDeg:60,verticalFovDeg:40,rangeMeters:100};cameraApplied.value=false}
async function loadScene(value:boolean){const generation=++loadGeneration;if(!value)return;formReady.value=false;loading.value=true;error.value='';try{await monitor.loadSceneConfig();if(!props.open||generation!==loadGeneration)return;form.value=JSON.parse(JSON.stringify(monitor.sceneConfig));form.value.cameraPositions??={};form.value.cameraDirections??={};cameraId.value=monitor.selectedCameraId||monitor.devices[0]?.id||'';loadCamera();formReady.value=true}catch(e){if(generation===loadGeneration)error.value='无法读取已保存的配准，未允许覆盖：'+(e as Error).message}finally{if(generation===loadGeneration)loading.value=false}}
watch(()=>props.open,loadScene);watch(cameraId,loadCamera);
function applyCamera(){if(!cameraId.value)return;form.value.cameraPositions??={};form.value.cameraDirections??={};if(positionEnabled.value)form.value.cameraPositions[cameraId.value]={...position.value};else delete form.value.cameraPositions[cameraId.value];if(directionEnabled.value)form.value.cameraDirections[cameraId.value]={...direction.value};else delete form.value.cameraDirections[cameraId.value];cameraApplied.value=true}
async function save(){if(busy.value||!formReady.value||!auth.can('devices'))return;applyCamera();busy.value=true;error.value='';try{await monitor.saveSceneConfig(form.value);camera.toast(rooftopEnabled.value?'相机地图配准已保存':'模型配准已保存','success');emit('close')}catch(e){error.value=(e as Error).message}finally{busy.value=false}}
</script>

<style scoped>
.scene-registration { width: min(960px, 100%); }
.registration-sections {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  flex-shrink: 0;
  padding: 12px 24px;
  border-bottom: 1px solid #e0e7f2;
}
.registration-sections .btn { padding: 7px 12px; min-height: 34px; font-size: 13px; }
.registration-sections .btn[aria-pressed="true"] {
  background: #edf4ff;
  border-color: #9fc0f4;
  color: #1859ae;
  font-weight: 600;
}
.rooftop-registration{padding:16px;border:1px solid #cbdcf1;border-radius:9px;background:#f5f9ff;margin-bottom:18px}
.projection-values{display:flex;flex-wrap:wrap;gap:12px 28px;margin:16px 0}.projection-values div{display:flex;gap:9px;align-items:baseline}.projection-values dt{font-size:12px;color:#687c96}.projection-values dd{margin:0;font-size:15px;font-weight:600;font-variant-numeric:tabular-nums}
.anchor-settings,.manual-registration{margin-top:14px}.anchor-settings summary,.manual-registration summary{cursor:pointer;font-weight:600;padding:10px 0}.anchor-camera{margin:16px 0 6px}.anchor-camera>.field-triple{margin-top:8px}.manual-registration{padding:0 4px 14px}
</style>
