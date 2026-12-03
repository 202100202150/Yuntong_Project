export interface DesktopWindowState { maximized:boolean; minimized:boolean; fullscreen:boolean; pane:'main'|'scene'|'video' }
export interface DesktopVideoFile { path:string; name:string }
declare global { interface Window { yuntongDesktop?: { platform:string; selectVideo(cameraId:'camera1'|'camera2'):Promise<DesktopVideoFile|null>; minimize():Promise<DesktopWindowState>; maximize():Promise<DesktopWindowState>; close():Promise<void>; windowState():Promise<DesktopWindowState>; onWindowState(callback:(state:DesktopWindowState)=>void):()=>void } } }
