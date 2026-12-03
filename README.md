# 云瞳 AIRSPACE

当前桌面软件源码版本：2026-12-03。桌面与 Web 共用 Vue 前端和 Node.js 后端，Python 服务负责视频采集、无人机检测、跟踪与双目定位。

## 项目结构

- `frontend/`：Vue 工作台、米制校园 GLB、相机地图配准和目标航迹显示。
- `backend/`：产品 API、账号与权限、设备、录像、模型和标定管理。
- `desktop-app/`：Electron 桌面入口、构建脚本、测试和当前 `models/drone.onnx`。
- `camera-rtsp-low-latency/`：双路视频、TensorRT 检测、跟踪、标定与测距。
- `calibration/outdoor-20261202/`：可分别导入 Camera1、Camera2 的室外外参。

仓库不包含 Python 虚拟环境、`python-gpu/`、`node_modules/`、真实 `.env`、数据库、录像、缓存或安装包。需要在部署机器安装依赖；无需旧项目目录。

## 启动桌面软件

使用 Node.js 22.13 或更新版本，在仓库根目录执行：

```powershell
npm --prefix frontend ci
npm --prefix backend ci
npm --prefix desktop-app ci
npm --prefix desktop-app run desktop:run
```

该命令构建共享前端并启动 Electron。未配置摄像机或 GPU 时仍可打开管理界面。首次启动需创建管理员账号，无预置通用密码。

视频与检测需另行准备 Python 环境，并设置以下绝对路径；示例中解释器应替换为本机已配置好的位置：

```powershell
$env:YUNTONG_CAMERA_PYTHON = 'E:\YuntongRuntime\.venv\Scripts\python.exe'
$env:YUNTONG_CAMERA_PROJECT_DIR = (Resolve-Path '.\camera-rtsp-low-latency').Path
$env:YUNTONG_DRONE_MODEL = (Resolve-Path '.\desktop-app\models\drone.onnx').Path
npm --prefix desktop-app run desktop:run
```

普通视频采集/标定依赖见 `camera-rtsp-low-latency/requirements.txt`；当前 GPU 运行环境固定依赖见 `requirements-gpu.txt`，CUDA/OpenCV/TensorRT 环境准备脚本位于 `desktop-app/scripts/gpu/`。GPU 脚本有对应硬件和 CUDA 版本检查，安装前请阅读脚本参数。也可通过 `%APPDATA%\YuntongAIRSPACE\runtime-config.json` 设置运行路径。

摄像机地址和账号请在设备管理中配置，或参考 `camera-rtsp-low-latency/.env.example`。不要提交真实 `.env`。

## 当前室外标定与地图位置

- 基线保留为外参文件中的 **30.46623959487774 m**。
- Camera1 对应原始标定的 `l`，Camera2 对应 `r`；分别使用 `calibration/outdoor-20261202/` 中同名 JSON。
- 两份外参在“设备 → 模型坐标配准 → 双目相机标定”分别导入，配齐后自动保存应用。当前 `spatial-config.json` 已含相同外参。
- 新机器打开模型坐标配准，点击“使用室外标定相机位置”并保存。图示灰色平台右侧为 Camera1，左侧为 Camera2，地图间距与标定基线一致，比例为 1:1。
- 原点取两光学中心中点。地图安装高度暂按可见平台上方 1.5 m 设置，保留两机约 0.038 m 高差；它是地图显示假设，不是现场测量高度。
- 当前有效测距过滤上限仍为 100 m；外参格式转换不构成 200 m 精度验收。

## 数据与构建

开发模式持久数据默认位于项目 `work/data/`；安装版位于 `YuntongWorkbench.exe` 同级 `data/`。`YUNTONG_DATA_DIR` 可覆盖数据目录。登录与浏览器缓存位于 `%APPDATA%\YuntongAIRSPACE`，可用 `YUNTONG_PROFILE_DIR` 改变位置。

```powershell
npm --prefix desktop-app run desktop:pack
npm --prefix desktop-app run desktop:dist
```

当前打包脚本需要构建机器预先准备项目根目录的 `python-gpu/.venv/Scripts/python.exe`，以及 `tools/ffmpeg/ffmpeg.exe`、`ffprobe.exe`。脚本会将本机构建用 GPU 环境和 FFmpeg 复制进安装包；这些运行依赖不上传 Git。硬件驱动仍须在目标机器配置。

只验证前端构建可运行 `npm --prefix frontend run build`；后端测试可运行 `npm --prefix backend test`。真实摄像机、GPU 性能及现场测距精度需在对应设备上验收。
